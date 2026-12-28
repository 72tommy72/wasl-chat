import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { probeIsoMedia, probeWav, probeWebm } from './media-probe';

/** Real files made with ffmpeg (test/fixtures/media), a few KB each. */
const fixture = (name: string) => join(__dirname, '..', '..', 'test', 'fixtures', 'media', name);

describe('media probes', () => {
  let dir: string;

  beforeAll(async () => {
    dir = await mkdtemp(join(tmpdir(), 'probe-spec-'));
  });

  afterAll(async () => {
    await rm(dir, { recursive: true, force: true });
  });

  const scratch = async (name: string, data: Buffer) => {
    const path = join(dir, name);
    await writeFile(path, data);
    return path;
  };

  describe('ISO base media (MP4, MOV, M4A)', () => {
    it('reads tracks, duration and size of an MP4 with video and audio', async () => {
      expect(await probeIsoMedia(fixture('clip.mp4'))).toEqual({
        hasVideo: true,
        hasAudio: true,
        durationMs: 1500,
        width: 320,
        height: 240,
      });
    });

    it('finds the movie box at the end of the file (no "fast start")', async () => {
      expect(await probeIsoMedia(fixture('moov-at-end.mp4'))).toMatchObject({
        hasVideo: true,
        hasAudio: false,
        durationMs: 1500,
        width: 320,
      });
    });

    it('applies the rotation of portrait phone videos', async () => {
      expect(await probeIsoMedia(fixture('portrait.mp4'))).toMatchObject({
        width: 240,
        height: 320,
      });
    });

    it('reads QuickTime movies and audio-only M4A files', async () => {
      expect(await probeIsoMedia(fixture('clip.mov'))).toMatchObject({
        hasVideo: true,
        width: 160,
        height: 120,
        durationMs: 1000,
      });
      const voice = await probeIsoMedia(fixture('voice.m4a'));
      expect(voice).toMatchObject({ hasVideo: false, hasAudio: true, width: null });
      expect(voice?.durationMs).toBeGreaterThanOrEqual(1950);
      expect(voice?.durationMs).toBeLessThanOrEqual(2100);
    });

    it('refuses truncated or malformed structures', async () => {
      const clip = await readFile(fixture('clip.mp4'));
      expect(await probeIsoMedia(await scratch('cut.mp4', clip.subarray(0, 100)))).toBeNull();
      // A box claiming more bytes than the file has.
      const lying = Buffer.from(clip);
      lying.writeUInt32BE(0x7fffffff, 0);
      expect(await probeIsoMedia(await scratch('lying.mp4', lying))).toBeNull();
      expect(await probeIsoMedia(await scratch('empty.mp4', Buffer.alloc(0)))).toBeNull();
    });
  });

  describe('WebM', () => {
    it('reads video and audio tracks, size and duration', async () => {
      const info = await probeWebm(fixture('clip.webm'));
      expect(info).toMatchObject({
        docType: 'webm',
        hasVideo: true,
        hasAudio: true,
        width: 320,
        height: 180,
      });
      expect(info?.durationMs).toBeGreaterThanOrEqual(1990);
      expect(info?.durationMs).toBeLessThanOrEqual(2050);
    });

    it('recognises audio-only files (voice notes)', async () => {
      const info = await probeWebm(fixture('voice.webm'));
      expect(info).toMatchObject({ hasVideo: false, hasAudio: true });
      expect(info?.durationMs).toBeGreaterThanOrEqual(2450);
    });

    it('accepts streamed recordings without a duration (like MediaRecorder output)', async () => {
      expect(await probeWebm(fixture('recorded.webm'))).toMatchObject({
        hasAudio: true,
        durationMs: null,
      });
    });

    it('refuses files that are not EBML', async () => {
      expect(await probeWebm(fixture('clip.mp4'))).toBeNull();
      const clip = await readFile(fixture('clip.webm'));
      expect(await probeWebm(await scratch('cut.webm', clip.subarray(0, 30)))).toBeNull();
    });
  });

  it('reads the duration of a PCM WAV file', async () => {
    expect(await probeWav(fixture('tone.wav'))).toBe(1250);
    expect(await probeWav(await scratch('bad.wav', Buffer.from('RIFF....WAVE')))).toBeNull();
  });
});
