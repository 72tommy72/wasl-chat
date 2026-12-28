import { probeIsoMedia, probeWav, probeWebm } from '../media/media-probe';
import type { DetectedType } from './file-type';

export interface MediaDetails {
  detected: DetectedType;
  durationMs: number | null;
  width: number | null;
  height: number | null;
}

/**
 * Settles what a media container holds, from its structure rather than its first bytes: an MP4
 * or WebM with a video track is a VIDEO, one with audio only is AUDIO, anything else (no
 * tracks, malformed boxes) is refused (null). Also reads duration and video dimensions.
 */
export async function refineMedia(
  path: string,
  detected: DetectedType,
): Promise<MediaDetails | null> {
  switch (detected.container) {
    case undefined:
      return { detected, durationMs: null, width: null, height: null };
    case 'wav':
      return { detected, durationMs: await probeWav(path), width: null, height: null };
    case 'iso': {
      const info = await probeIsoMedia(path);
      if (info === null) return null;
      if (info.hasVideo) {
        const video: DetectedType =
          detected.kind === 'VIDEO'
            ? detected
            : { mimeType: 'video/mp4', kind: 'VIDEO', extension: 'mp4', container: 'iso' };
        return {
          detected: video,
          durationMs: info.durationMs,
          width: info.width,
          height: info.height,
        };
      }
      if (!info.hasAudio) return null;
      const audio: DetectedType = {
        mimeType: 'audio/mp4',
        kind: 'AUDIO',
        extension: 'm4a',
        container: 'iso',
      };
      return { detected: audio, durationMs: info.durationMs, width: null, height: null };
    }
    case 'ebml': {
      const info = await probeWebm(path);
      if (info === null) return null;
      if (info.hasVideo) {
        // Matroska video (.mkv) is not playable in browsers: only WebM is accepted.
        if (info.docType !== 'webm') return null;
        return {
          detected: { mimeType: 'video/webm', kind: 'VIDEO', extension: 'webm', container: 'ebml' },
          durationMs: info.durationMs,
          width: info.width,
          height: info.height,
        };
      }
      if (!info.hasAudio) return null;
      return { detected, durationMs: info.durationMs, width: null, height: null };
    }
  }
}
