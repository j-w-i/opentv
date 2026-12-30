import path from 'node:path';
import type { MediaProbeResult, StitchClipInput } from './ffmpeg.ts';

const IMAGE_EXTENSIONS = new Set(['.png', '.jpg', '.jpeg', '.webp', '.gif', '.avif', '.bmp']);

/**
 * Computes a probed clip's playable end timestamp relative to container start,
 * accounting for stream start offsets without double-adding them on containers
 * (such as Matroska) where only container duration is reported.
 */
export function probeClipEndSec(
  probe: MediaProbeResult,
  clip: Pick<StitchClipInput, 'muted'>,
  keepClipAudio = true,
): number {
  const videoEnd = probe.videoDurationSec && probe.videoDurationSec > 0
    ? probe.videoDurationSec + (probe.videoStartSec ?? 0)
    : probe.durationSec;
  const useOriginalAudio = keepClipAudio && probe.hasAudio && clip.muted !== true;
  const audioEnd = useOriginalAudio && probe.audioDurationSec && probe.audioDurationSec > 0
    ? probe.audioDurationSec + (probe.audioStartSec ?? 0)
    : 0;
  return Math.max(videoEnd > 0 ? videoEnd : 0, audioEnd > 0 ? audioEnd : 0);
}

/**
 * Resolves the effective playback duration of a stitch clip so sequential audio
 * planning and alignment stay consistent with the actual footage rendered by ffmpeg.
 */
export async function resolveClipPlaybackDurationSec(
  clip: StitchClipInput,
  probeFn: (filePath: string, signal?: AbortSignal) => Promise<MediaProbeResult>,
  options: { signal?: AbortSignal; requireVideoProbe?: boolean; keepClipAudio?: boolean } = {},
): Promise<number | null> {
  const ext = path.extname(clip.path).toLowerCase();
  if (IMAGE_EXTENSIONS.has(ext)) {
    return clip.durationSec && clip.durationSec > 0 ? clip.durationSec : 3;
  }

  const keepClipAudio = options.keepClipAudio ?? true;
  let availableDur: number | undefined;
  try {
    const probe = await probeFn(clip.path, options.signal);
    const measured = probeClipEndSec(probe, clip, keepClipAudio);
    if (measured > 0) availableDur = measured;
  } catch {
    // fail-open: fall back to stored clip metadata when media probing is unavailable
  }

  if (options.requireVideoProbe && availableDur === undefined) return null;

  const speed = clip.speed && clip.speed > 0 ? clip.speed : 1;
  if (clip.trimStartSec !== undefined && clip.trimEndSec !== undefined) {
    const trimSourceDur = Math.max(0.2, clip.trimEndSec - clip.trimStartSec);
    if (availableDur !== undefined) {
      const trimmedAvailable = Math.max(0, availableDur - Math.max(0, clip.trimStartSec));
      return Math.max(0.2, Math.min(trimSourceDur, trimmedAvailable || availableDur) / speed);
    }
    return trimSourceDur / speed;
  }
  if (clip.durationSec && clip.durationSec > 0) {
    return availableDur !== undefined ? Math.min(clip.durationSec, availableDur / speed) : clip.durationSec;
  }
  return availableDur !== undefined ? availableDur / speed : 5;
}
