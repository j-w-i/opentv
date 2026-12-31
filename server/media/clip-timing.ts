import path from 'node:path';
import type { MediaProbeResult, StitchClipInput } from './ffmpeg.ts';

const IMG_EXT = new Set(['.png', '.jpg', '.jpeg', '.webp', '.gif', '.avif', '.bmp']);

/** Probed clip end relative to container start without double-adding offsets on containers lacking stream durations. */
export function probeClipEndSec(
  probe: MediaProbeResult,
  clip: Pick<StitchClipInput, 'muted'>,
  keepClipAudio = true,
): number {
  const vEnd = probe.videoDurationSec && probe.videoDurationSec > 0
    ? probe.videoDurationSec + (probe.videoStartSec ?? 0) : probe.durationSec;
  const aEnd = keepClipAudio && probe.hasAudio && clip.muted !== true && probe.audioDurationSec && probe.audioDurationSec > 0
    ? probe.audioDurationSec + (probe.audioStartSec ?? 0) : 0;
  return Math.max(0, vEnd, aEnd);
}

/** Resolves effective playback duration of a stitch clip to match ffmpeg output. */
export async function resolveClipPlaybackDurationSec(
  clip: StitchClipInput,
  probeFn: (filePath: string, signal?: AbortSignal) => Promise<MediaProbeResult>,
  opts: { signal?: AbortSignal; requireVideoProbe?: boolean; keepClipAudio?: boolean } = {},
): Promise<number | null> {
  if (IMG_EXT.has(path.extname(clip.path).toLowerCase())) {
    return clip.durationSec && clip.durationSec > 0 ? clip.durationSec : 3;
  }
  let avail: number | undefined;
  try {
    const end = probeClipEndSec(await probeFn(clip.path, opts.signal), clip, opts.keepClipAudio ?? true);
    if (end > 0) avail = end;
  } catch {
    // fail-open: fall back to stored metadata
  }
  if (opts.requireVideoProbe && avail === undefined) return null;
  const speed = clip.speed && clip.speed > 0 ? clip.speed : 1;
  if (clip.trimStartSec !== undefined && clip.trimEndSec !== undefined) {
    const trim = Math.max(0.2, clip.trimEndSec - clip.trimStartSec);
    if (avail === undefined) return trim / speed;
    const rem = Math.max(0, avail - Math.max(0, clip.trimStartSec));
    return Math.max(0.2, Math.min(trim, rem || avail) / speed);
  }
  if (clip.durationSec && clip.durationSec > 0) {
    return avail !== undefined ? Math.min(clip.durationSec, avail / speed) : clip.durationSec;
  }
  return avail !== undefined ? avail / speed : 5;
}
