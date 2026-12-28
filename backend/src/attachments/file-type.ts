import type { AttachmentKind } from '../generated/prisma/client';

export interface DetectedType {
  mimeType: string;
  kind: AttachmentKind;
  /** Canonical extension, without the dot. */
  extension: string;
  /**
   * Media containers whose tracks decide what the file is (a video, or audio only) and that
   * carry duration and dimensions; see `probeMedia`.
   */
  container?: 'iso' | 'ebml' | 'wav';
}

/** Bytes needed to recognise every supported format. */
export const SNIFF_BYTES = 4_100;

const OFFICE_TYPES: Record<string, string> = {
  docx: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  xlsx: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  pptx: 'application/vnd.openxmlformats-officedocument.presentationml.presentation',
};

/** ISO base media brands of MP4 video (including 3GPP and Apple M4V). */
const VIDEO_BRANDS = new Set([
  'isom',
  'iso2',
  'iso4',
  'iso5',
  'iso6',
  'mp41',
  'mp42',
  'avc1',
  'dash',
  'M4V ',
  'M4VH',
  'M4VP',
  'mmp4',
  '3gp4',
  '3gp5',
  '3gp6',
  '3g2a',
  'MSNV',
]);

const TEXT_TYPES: Record<string, string> = {
  txt: 'text/plain',
  md: 'text/plain',
  log: 'text/plain',
  csv: 'text/csv',
};

const startsWith = (head: Buffer, bytes: readonly number[], offset = 0): boolean =>
  head.length >= offset + bytes.length &&
  bytes.every((byte, index) => head[offset + index] === byte);
const ascii = (head: Buffer, text: string, offset = 0): boolean =>
  startsWith(head, [...Buffer.from(text, 'ascii')], offset);

/**
 * Identifies a file from its content (magic bytes), never from the client's Content-Type or the
 * file name. Only an allowlist of formats is accepted; anything else — HTML, SVG (scriptable),
 * executables, archives other than ZIP — returns null and is refused.
 *
 * The file name is consulted only to tell apart formats that share a container: ZIP-based
 * Office documents, and plain-text files (which have no signature).
 */
export function detectFileType(head: Buffer, fileName: string): DetectedType | null {
  const extension = extensionOf(fileName);

  if (startsWith(head, [0xff, 0xd8, 0xff])) return image('image/jpeg', 'jpg');
  if (startsWith(head, [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])) {
    return image('image/png', 'png');
  }
  if (ascii(head, 'GIF87a') || ascii(head, 'GIF89a')) return image('image/gif', 'gif');
  if (ascii(head, 'RIFF') && ascii(head, 'WEBP', 8)) return image('image/webp', 'webp');

  if (ascii(head, '%PDF-')) return file('application/pdf', 'pdf');

  if (ascii(head, 'RIFF') && ascii(head, 'WAVE', 8)) {
    return { ...audio('audio/wav', 'wav'), container: 'wav' };
  }
  if (ascii(head, 'OggS')) return audio('audio/ogg', 'ogg');
  if (ascii(head, 'ID3') || isMpegFrame(head)) return audio('audio/mpeg', 'mp3');
  if (ascii(head, 'ftyp', 4)) {
    const brand = head.toString('latin1', 8, 12);
    if (brand === 'M4A ' || brand === 'M4B ') {
      return { ...audio('audio/mp4', 'm4a'), container: 'iso' };
    }
    if (brand === 'qt  ') return { ...video('video/quicktime', 'mov'), container: 'iso' };
    if (VIDEO_BRANDS.has(brand)) return { ...video('video/mp4', 'mp4'), container: 'iso' };
    // Anything else in an ISO box (HEIC/AVIF images, …) is not on the allowlist.
    return null;
  }
  // WebM/Matroska (EBML). Browsers record voice notes as audio/webm (Opus) and videos as
  // video/webm; the tracks decide which one this is.
  if (startsWith(head, [0x1a, 0x45, 0xdf, 0xa3])) {
    return { ...audio('audio/webm', 'webm'), container: 'ebml' };
  }

  if (startsWith(head, [0x50, 0x4b, 0x03, 0x04])) {
    const office = OFFICE_TYPES[extension];
    return office === undefined ? file('application/zip', 'zip') : file(office, extension);
  }

  const text = TEXT_TYPES[extension];
  if (text !== undefined && isPlainText(head)) return file(text, extension);
  return null;
}

/** MPEG audio frame header: 11 sync bits, a valid version and layer. */
function isMpegFrame(head: Buffer): boolean {
  const [first, second] = [head[0], head[1]];
  if (first !== 0xff || second === undefined || (second & 0xe0) !== 0xe0) return false;
  const version = (second >> 3) & 0x03;
  const layer = (second >> 1) & 0x03;
  return version !== 0x01 && layer !== 0x00;
}

/** Valid UTF-8 without NUL or other binary control characters (tab/newlines allowed). */
function isPlainText(head: Buffer): boolean {
  if (head.length === 0) return false;
  // A multi-byte character may be cut at the end of the sample; ignore up to 3 trailing bytes.
  const sample = head.length >= SNIFF_BYTES ? head.subarray(0, head.length - 3) : head;
  for (const byte of sample) {
    if (byte < 0x09 || (byte > 0x0d && byte < 0x20) || byte === 0x7f) return false;
  }
  try {
    new TextDecoder('utf-8', { fatal: true }).decode(sample);
    return true;
  } catch {
    return false;
  }
}

export function extensionOf(fileName: string): string {
  const match = /\.([A-Za-z0-9]{1,10})$/.exec(fileName);
  return match?.[1]?.toLowerCase() ?? '';
}

const image = (mimeType: string, extension: string): DetectedType => ({
  mimeType,
  kind: 'IMAGE',
  extension,
});
const audio = (mimeType: string, extension: string): DetectedType => ({
  mimeType,
  kind: 'AUDIO',
  extension,
});
const video = (mimeType: string, extension: string): DetectedType => ({
  mimeType,
  kind: 'VIDEO',
  extension,
});
const file = (mimeType: string, extension: string): DetectedType => ({
  mimeType,
  kind: 'FILE',
  extension,
});

const MAX_FILE_NAME_LENGTH = 200;

/**
 * A display name safe for storage, headers and file systems: no path, no control characters,
 * no reserved characters, bounded length, and an extension that matches the detected content
 * (so `invoice.pdf.exe` holding a PDF is offered as `invoice.pdf.exe.pdf`, never as an `.exe`).
 */
export function safeFileName(original: string, detected: DetectedType): string {
  const base =
    original
      .normalize('NFC')
      .split(/[/\\]/)
      .pop()
      ?.replace(/[\p{Cc}\p{Cf}]/gu, '')
      .replace(/[<>:"|?*]/g, '_')
      .replace(/\s+/g, ' ')
      .replace(/^[\s.]+|[\s.]+$/g, '') ?? '';
  let name = base === '' ? 'file' : base;
  const matches =
    extensionOf(name) === detected.extension ||
    (detected.extension === 'jpg' && extensionOf(name) === 'jpeg');
  if (!matches) name = `${name}.${detected.extension}`;
  const chars = Array.from(name);
  if (chars.length > MAX_FILE_NAME_LENGTH) {
    const suffix = `.${detected.extension}`;
    name = chars.slice(0, MAX_FILE_NAME_LENGTH - suffix.length).join('') + suffix;
  }
  return name;
}

/** `Content-Disposition` value with an ASCII fallback and the exact UTF-8 name (RFC 6266/5987). */
export function contentDisposition(type: 'inline' | 'attachment', fileName: string): string {
  const fallback = fileName.replace(/[^\x20-\x7e]/g, '_').replace(/["\\]/g, '_');
  const encoded = encodeURIComponent(fileName).replace(
    /['()*]/g,
    (char) => `%${char.charCodeAt(0).toString(16).toUpperCase()}`,
  );
  return `${type}; filename="${fallback}"; filename*=UTF-8''${encoded}`;
}
