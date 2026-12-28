import { open, type FileHandle } from 'node:fs/promises';

/** What a probe found in an audio or video container. */
export interface MediaInfo {
  hasVideo: boolean;
  hasAudio: boolean;
  durationMs: number | null;
  /** Display size of the first video track (rotation applied), when there is one. */
  width: number | null;
  height: number | null;
}

/** Bounds for untrusted files: a container that needs more than this is refused. */
const MAX_MOOV_BYTES = 32 * 1024 * 1024;
const MAX_TOP_LEVEL_BOXES = 10_000;
const EBML_HEAD_BYTES = 2 * 1024 * 1024;

/**
 * ISO base media files (MP4, QuickTime, M4A): walks the top-level boxes to `moov`, wherever it
 * is (front or end of the file), then reads the movie header and the tracks' header and handler
 * boxes. Returns null when the structure is not a well-formed movie.
 */
export async function probeIsoMedia(path: string): Promise<MediaInfo | null> {
  const file = await open(path, 'r');
  try {
    const { size } = await file.stat();
    let offset = 0;
    for (let count = 0; offset + 8 <= size && count < MAX_TOP_LEVEL_BOXES; count++) {
      const header = await read(file, offset, 16);
      let boxSize = header.readUInt32BE(0);
      const type = header.toString('latin1', 4, 8);
      let headerSize = 8;
      if (boxSize === 1) {
        if (header.length < 16) return null;
        boxSize = Number(header.readBigUInt64BE(8));
        headerSize = 16;
      } else if (boxSize === 0) {
        boxSize = size - offset;
      }
      if (boxSize < headerSize || offset + boxSize > size) return null;
      if (type === 'moov') {
        if (boxSize > MAX_MOOV_BYTES) return null;
        return parseMoov(await read(file, offset + headerSize, boxSize - headerSize));
      }
      offset += boxSize;
    }
    return null;
  } finally {
    await file.close();
  }
}

function parseMoov(moov: Buffer): MediaInfo | null {
  const info: MediaInfo = {
    hasVideo: false,
    hasAudio: false,
    durationMs: null,
    width: null,
    height: null,
  };
  const mvhd = child(moov, 'mvhd');
  if (mvhd !== undefined && mvhd.length >= 20) {
    const version = mvhd[0];
    const [timescale, duration] =
      version === 1 && mvhd.length >= 32
        ? [mvhd.readUInt32BE(20), Number(mvhd.readBigUInt64BE(24))]
        : [mvhd.readUInt32BE(12), mvhd.readUInt32BE(16)];
    if (timescale > 0 && duration > 0 && duration !== 0xffffffff) {
      info.durationMs = Math.round((duration / timescale) * 1000);
    }
  }
  for (const trak of children(moov, 'trak')) {
    const handler = child(child(trak, 'mdia') ?? Buffer.alloc(0), 'hdlr');
    const kind =
      handler !== undefined && handler.length >= 12 ? handler.toString('latin1', 8, 12) : '';
    if (kind === 'soun') info.hasAudio = true;
    if (kind !== 'vide') continue;
    info.hasVideo = true;
    const tkhd = child(trak, 'tkhd');
    if (tkhd === undefined || info.width !== null) continue;
    const base = tkhd[0] === 1 ? 52 : 40; // the matrix follows the version-dependent times
    if (tkhd.length < base + 44) continue;
    const width = Math.round(tkhd.readUInt32BE(base + 36) / 65_536);
    const height = Math.round(tkhd.readUInt32BE(base + 40) / 65_536);
    // A 90° or 270° rotation matrix (a = 0, b = ±1): phones record portrait video this way.
    const rotated = tkhd.readInt32BE(base) === 0 && Math.abs(tkhd.readInt32BE(base + 4)) === 65_536;
    if (width > 0 && height > 0) {
      info.width = rotated ? height : width;
      info.height = rotated ? width : height;
    }
  }
  return info;
}

/** Payloads of the direct child boxes of `type` inside a box payload. */
function children(parent: Buffer, type: string): Buffer[] {
  const found: Buffer[] = [];
  let offset = 0;
  while (offset + 8 <= parent.length) {
    const size = parent.readUInt32BE(offset);
    if (size < 8 || offset + size > parent.length) break;
    if (parent.toString('latin1', offset + 4, offset + 8) === type) {
      found.push(parent.subarray(offset + 8, offset + size));
    }
    offset += size;
  }
  return found;
}

const child = (parent: Buffer, type: string): Buffer | undefined => children(parent, type)[0];

// ─── Matroska / WebM ─────────────────────────────────────────────────────────────────────────

const EBML = 0x1a45dfa3;
const DOC_TYPE = 0x4282;
const SEGMENT = 0x18538067;
const INFO = 0x1549a966;
const TIMECODE_SCALE = 0x2ad7b1;
const DURATION = 0x4489;
const TRACKS = 0x1654ae6b;
const TRACK_ENTRY = 0xae;
const TRACK_TYPE = 0x83;
const VIDEO = 0xe0;
const PIXEL_WIDTH = 0xb0;
const PIXEL_HEIGHT = 0xba;
const CLUSTER = 0x1f43b675;

export interface WebmInfo extends MediaInfo {
  docType: string;
}

/**
 * Matroska / WebM: reads the EBML header (document type), the segment info (duration) and the
 * track entries (types, video size) from the start of the file. Browser recordings
 * (MediaRecorder) carry no duration, so it may be null. Returns null when malformed.
 */
export async function probeWebm(path: string): Promise<WebmInfo | null> {
  const file = await open(path, 'r');
  let head: Buffer;
  try {
    head = await read(file, 0, EBML_HEAD_BYTES);
  } finally {
    await file.close();
  }
  const header = element(head, 0);
  if (header?.id !== EBML) return null;
  const docType = findChild(head, header, DOC_TYPE);
  const info: WebmInfo = {
    docType: docType === undefined ? '' : head.toString('latin1', docType.start, docType.end),
    hasVideo: false,
    hasAudio: false,
    durationMs: null,
    width: null,
    height: null,
  };
  const segment = element(head, header.end);
  if (segment?.id !== SEGMENT) return null;

  let timecodeScale = 1_000_000;
  let duration: number | null = null;
  for (const entry of elementsIn(head, segment.start, segment.end)) {
    if (entry.id === CLUSTER) break; // metadata comes before the media data
    if (entry.id === INFO) {
      for (const field of elementsIn(head, entry.start, entry.end)) {
        if (field.id === TIMECODE_SCALE) timecodeScale = readUint(head, field) || timecodeScale;
        if (field.id === DURATION) duration = readFloat(head, field);
      }
    }
    if (entry.id === TRACKS) {
      for (const track of elementsIn(head, entry.start, entry.end)) {
        if (track.id !== TRACK_ENTRY) continue;
        const type = findChild(head, track, TRACK_TYPE);
        const trackType = type === undefined ? 0 : readUint(head, type);
        if (trackType === 2) info.hasAudio = true;
        if (trackType !== 1) continue;
        info.hasVideo = true;
        const video = findChild(head, track, VIDEO);
        if (video === undefined || info.width !== null) continue;
        const width = findChild(head, video, PIXEL_WIDTH);
        const height = findChild(head, video, PIXEL_HEIGHT);
        if (width !== undefined && height !== undefined) {
          info.width = readUint(head, width) || null;
          info.height = readUint(head, height) || null;
        }
      }
    }
  }
  if (duration !== null && duration > 0) {
    info.durationMs = Math.round((duration * timecodeScale) / 1_000_000);
  }
  return info;
}

interface Element {
  id: number;
  /** Payload bounds in the buffer (end clamped to the buffer for unknown or long sizes). */
  start: number;
  end: number;
}

function element(buffer: Buffer, offset: number): Element | undefined {
  const id = vint(buffer, offset, true);
  if (id === undefined) return undefined;
  const size = vint(buffer, offset + id.length, false);
  if (size === undefined) return undefined;
  const start = offset + id.length + size.length;
  const end = size.unknown ? buffer.length : Math.min(buffer.length, start + size.value);
  return { id: id.value, start, end };
}

function* elementsIn(buffer: Buffer, start: number, end: number): Generator<Element> {
  let offset = start;
  while (offset < end) {
    const next = element(buffer, offset);
    if (next === undefined || next.start > end) return;
    yield next;
    if (next.end <= offset) return;
    offset = next.end;
  }
}

function findChild(buffer: Buffer, parent: Element, id: number): Element | undefined {
  for (const entry of elementsIn(buffer, parent.start, parent.end)) {
    if (entry.id === id) return entry;
  }
  return undefined;
}

/** EBML variable-length integer; element ids keep their length marker, sizes do not. */
function vint(
  buffer: Buffer,
  offset: number,
  keepMarker: boolean,
): { value: number; length: number; unknown: boolean } | undefined {
  const first = buffer[offset];
  if (first === undefined || first === 0) return undefined;
  const length = Math.clz32(first) - 23; // leading zeros within the byte, plus one
  if (length > 8 || offset + length > buffer.length) return undefined;
  let value = keepMarker ? first : first & (0xff >> length);
  let allOnes = value === 0xff >> length;
  for (let index = 1; index < length; index++) {
    const byte = buffer[offset + index] ?? 0;
    value = value * 256 + byte;
    allOnes &&= byte === 0xff;
  }
  return { value, length, unknown: !keepMarker && allOnes };
}

function readUint(buffer: Buffer, entry: Element): number {
  let value = 0;
  for (let index = entry.start; index < entry.end && index < entry.start + 7; index++) {
    value = value * 256 + (buffer[index] ?? 0);
  }
  return value;
}

function readFloat(buffer: Buffer, entry: Element): number | null {
  const length = entry.end - entry.start;
  if (length === 4) return buffer.readFloatBE(entry.start);
  if (length === 8) return buffer.readDoubleBE(entry.start);
  return null;
}

// ─── WAV ─────────────────────────────────────────────────────────────────────────────────────

/** Duration of a PCM WAV file from its `fmt ` byte rate and `data` size. */
export async function probeWav(path: string): Promise<number | null> {
  const file = await open(path, 'r');
  try {
    const head = await read(file, 0, 64 * 1024);
    let byteRate = 0;
    let offset = 12;
    while (offset + 8 <= head.length) {
      const id = head.toString('latin1', offset, offset + 4);
      const size = head.readUInt32LE(offset + 4);
      if (id === 'fmt ' && offset + 20 <= head.length) byteRate = head.readUInt32LE(offset + 16);
      if (id === 'data') {
        return byteRate > 0 ? Math.round((size / byteRate) * 1000) : null;
      }
      offset += 8 + size + (size % 2);
    }
    return null;
  } finally {
    await file.close();
  }
}

async function read(file: FileHandle, position: number, length: number): Promise<Buffer> {
  const buffer = Buffer.alloc(length);
  const { bytesRead } = await file.read(buffer, 0, length, position);
  return buffer.subarray(0, bytesRead);
}
