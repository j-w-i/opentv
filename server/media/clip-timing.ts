import type { MediaProbeResult, StitchClipInput } from './ffmpeg.ts';

type ProbeFn = (filePath: string) => Promise<MediaProbeResult>;

const IMG_EXT = /\.(png|jpe?g|webp|gif|avif|bmp)$/i;

/** End of the picture or the retained primary audio, whichever is later, from the container start. */
function measuredEndSec(probe: MediaProbeResult, clip: StitchClipInput, keepClipAudio: boolean): number {
  // Matroska reports no stream durations, and its container duration already includes the stream offsets.
  const videoEnd = probe.videoDurationSec ? probe.videoDurationSec + (probe.videoStartSec ?? 0) : probe.durationSec;
  return keepClipAudio && !clip.muted && probe.audioDurationSec
    ? Math.max(videoEnd, probe.audioDurationSec + (probe.audioStartSec ?? 0)) : videoEnd;
}

/**
 * Seconds a clip occupies in the export. Narration and captions share it, so both follow the rendered cut.
 * Undefined when the duration is unknown, or cannot be measured and `measuredOnly` is set.
 */
export async function clipPlaybackSec(
  clip: StitchClipInput,
  probeFn: ProbeFn,
  keepClipAudio = true,
  measuredOnly = false,
): Promise<number | undefined> {
  const stored = clip.durationSec! > 0 ? clip.durationSec! : undefined;
  if (IMG_EXT.test(clip.path)) return stored ?? 3;
  let footage = 0;
  try {
    footage = measuredEndSec(await probeFn(clip.path), clip, keepClipAudio);
  } catch {
    // fail-open: fall back to stored metadata
  }
  if (measuredOnly && !footage) return undefined;
  const speed = clip.speed! > 0 ? clip.speed! : 1;
  const trimStart = Math.max(0, clip.trimStartSec ?? 0);
  const requested = clip.trimEndSec! > 0 ? Math.max(0.2, clip.trimEndSec! - trimStart) / speed : stored;
  const available = (footage - trimStart) / speed;
  return available > 0 ? Math.min(available, requested ?? available) : requested;
}

/** Cumulative cuts: clip `i` plays from `bounds[i]` to `bounds[i + 1]`. */
export async function clipBounds(
  clips: StitchClipInput[],
  probeFn: ProbeFn,
  keepClipAudio?: boolean,
  measuredOnly?: boolean,
  signal?: AbortSignal,
): Promise<number[] | undefined> {
  const bounds = [0];
  for (const [index, clip] of clips.entries()) {
    const seconds = await clipPlaybackSec(clip, probeFn, keepClipAudio, measuredOnly);
    // A cancelled probe looks like a failed one. Stop instead of measuring the remaining clips.
    signal?.throwIfAborted();
    if (measuredOnly && !seconds) return undefined;
    bounds.push(bounds[index] + (seconds ?? 5));
  }
  return bounds;
}
