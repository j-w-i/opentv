import path from 'node:path';
import type { CanvasDocument, ScriptShot } from '../../shared/types.ts';
import { probeMedia, type StitchClipInput } from '../media/ffmpeg.ts';

const IMAGE_EXTENSIONS = new Set(['.png', '.jpg', '.jpeg', '.webp', '.gif', '.avif', '.bmp']);

// Empty slots advance subtitle timing through clips without a corresponding shot.
export type EditorShot = Partial<ScriptShot>;

export function resolveEditorShots(
  canvas: CanvasDocument,
  connectedShots: ScriptShot[],
  clipNodeIds: Array<string | undefined>,
): EditorShot[] {
  const clipIndex = new Map<string, number>();
  clipNodeIds.forEach((id, index) => {
    if (id && !clipIndex.has(id)) clipIndex.set(id, index);
  });

  // Only a direct editor edge supplies a position for a detached shot, and an
  // explicitly bound shot takes priority over a detached shot at that same clip.
  const hasVisual = (shot: ScriptShot) => Boolean(shot.videoNodeId || shot.imageNodeId);
  const explicitClipIndex = (shot: ScriptShot) =>
    clipIndex.get(shot.videoNodeId ?? '') ?? clipIndex.get(shot.imageNodeId ?? '');
  const matched = new Map<number, ScriptShot>();
  const bind = (shot: ScriptShot, position?: number) => {
    const index = hasVisual(shot) ? explicitClipIndex(shot) : position;
    if (index !== undefined && index < clipNodeIds.length && !matched.has(index)) {
      matched.set(index, shot);
    }
  };
  if (connectedShots.length) {
    const claimedClipIndices = new Set<number>();
    for (const shot of connectedShots) {
      if (!hasVisual(shot)) continue;
      const index = explicitClipIndex(shot);
      if (index !== undefined && index < clipNodeIds.length) claimedClipIndices.add(index);
    }
    connectedShots.forEach((shot, position) => {
      if (!hasVisual(shot) && shot.visualBindingDetached && claimedClipIndices.has(position)) return;
      bind(shot, position);
    });
  } else {
    const visualIds = new Set(canvas.nodes.filter(n => n.type === 'image' || n.type === 'video').map(n => n.id));
    const children = new Map<string, string[]>();
    for (const { source, target } of canvas.edges) {
      if (!visualIds.has(target)) continue;
      if (!children.has(source)) children.set(source, []);
      children.get(source)!.push(target);
    }

    const inferred = new Map<number, ScriptShot | null>();
    for (const node of canvas.nodes) {
      if (node.type !== 'director' && node.type !== 'script' && node.type !== 'text') continue;
      const shots = node.data.scriptShots;
      if (!shots?.length) continue;
      if (shots.some(shot => hasVisual(shot) || shot.visualBindingDetached)) {
        for (const shot of shots) bind(shot);
        continue;
      }
      const reachable = new Set([node.id]);
      for (const id of reachable) {
        for (const child of children.get(id) ?? []) reachable.add(child);
      }
      let position = 0;
      clipNodeIds.forEach((id, index) => {
        if (!id || !reachable.has(id)) return;
        const shot = shots[position++];
        // Never guess between two scripts that both feed this clip.
        if (shot) inferred.set(index, inferred.has(index) ? null : shot);
      });
    }
    for (const [index, shot] of inferred) {
      if (shot && !matched.has(index)) matched.set(index, shot);
    }
  }
  return matched.size ? clipNodeIds.map((_, i) => matched.get(i) ?? {}) : [];
}

export function omittedEditorVoiceovers(
  canvas: CanvasDocument,
  connectedShots: ScriptShot[],
  matchedShots: EditorShot[],
  audioNodeIdToClipIndex: ReadonlyMap<string, number>,
): Set<string> {
  const omitted = new Set<string>();
  if (!matchedShots.length) return omitted;
  const matchedSet = new Set<EditorShot>(matchedShots);
  const candidateShots = connectedShots.length
    ? connectedShots
    : canvas.nodes.flatMap(n => {
      if (n.type !== 'director' && n.type !== 'script' && n.type !== 'text') return [];
      const shots = n.data.scriptShots;
      return shots?.some(shot => matchedSet.has(shot)) ? shots : [];
    });
  for (const shot of candidateShots) {
    if (shot.visualBindingDetached && shot.audioNodeId && !audioNodeIdToClipIndex.has(shot.audioNodeId)) {
      omitted.add(shot.audioNodeId);
    }
  }
  return omitted;
}

async function clipTimeline(clips: StitchClipInput[]): Promise<{ starts: number[]; ends: number[]; totalSec: number }> {
  const starts: number[] = [];
  const ends: number[] = [];
  let cursor = 0;
  for (const clip of clips) {
    starts.push(Number(cursor.toFixed(3)));
    let dur = clip.durationSec;
    if (!dur || dur <= 0) {
      const ext = path.extname(clip.path).toLowerCase();
      if (IMAGE_EXTENSIONS.has(ext)) {
        dur = 3;
      } else {
        try {
          const probe = await probeMedia(clip.path);
          dur = probe.durationSec > 0 ? probe.durationSec : 5;
        } catch {
          // fail-open: match alignSequentialAudioTracks 5s fallback when media probing fails
          dur = 5;
        }
      }
    }
    if (clip.trimStartSec !== undefined && clip.trimEndSec !== undefined) {
      dur = Math.max(0.2, clip.trimEndSec - clip.trimStartSec);
    }
    cursor += dur;
    ends.push(Number(cursor.toFixed(3)));
  }
  return { starts, ends, totalSec: Number(cursor.toFixed(3)) };
}

async function rawVoiceoverDurationSec(filePath: string): Promise<number> {
  try {
    const probe = await probeMedia(filePath);
    return probe.durationSec > 0 ? probe.durationSec : 3;
  } catch {
    // fail-open: match alignSequentialAudioTracks 3s fallback when media probing fails
    return 3;
  }
}

interface ScheduleMetrics {
  lostBound: number;
  lostTotal: number;
  truncatedMs: number;
  boundMissed: number;
  boundDelayMs: number;
}

function simulateVoiceovers<T extends { clipIndex?: number }>(
  order: readonly T[],
  starts: readonly number[],
  ends: readonly number[],
  totalSec: number,
  rawDurs: ReadonlyMap<T, number>,
): ScheduleMetrics {
  let voiceoverIdx = 0;
  let nextVoiceoverSec = 0;
  let lostBound = 0;
  let lostTotal = 0;
  let truncatedMs = 0;
  let boundMissed = 0;
  let boundDelayMs = 0;
  for (const track of order) {
    const mappedStart = track.clipIndex !== undefined ? starts[track.clipIndex] : undefined;
    const slotStart = mappedStart ?? starts[voiceoverIdx] ?? nextVoiceoverSec;
    const startSec = Math.max(nextVoiceoverSec, slotStart);
    const rawDur = rawDurs.get(track) ?? 3;
    if (startSec >= totalSec - 1e-6) {
      lostTotal++;
      if (track.clipIndex !== undefined) lostBound++;
    }
    const overflow = Math.max(0, startSec + rawDur - totalSec);
    truncatedMs += Math.round(overflow * 1000);
    if (track.clipIndex !== undefined && mappedStart !== undefined) {
      const delay = Math.max(0, startSec - mappedStart);
      boundDelayMs += Math.round(delay * 1000);
      const clipEnd = ends[track.clipIndex];
      if (clipEnd !== undefined && startSec >= clipEnd - 1e-6) boundMissed++;
    }
    nextVoiceoverSec = startSec + Math.max(0.5, rawDur);
    voiceoverIdx = track.clipIndex !== undefined ? Math.max(voiceoverIdx, track.clipIndex + 1) : voiceoverIdx + 1;
  }
  return { lostBound, lostTotal, truncatedMs, boundMissed, boundDelayMs };
}

function isParetoAdmissible(cand: ScheduleMetrics, base: ScheduleMetrics): boolean {
  return (
    cand.lostBound <= base.lostBound &&
    cand.lostTotal <= base.lostTotal &&
    cand.truncatedMs <= base.truncatedMs &&
    cand.boundMissed <= base.boundMissed &&
    cand.boundDelayMs <= base.boundDelayMs
  );
}

function compareMetrics(a: ScheduleMetrics, b: ScheduleMetrics): number {
  return (
    a.lostBound - b.lostBound ||
    a.lostTotal - b.lostTotal ||
    a.truncatedMs - b.truncatedMs ||
    a.boundMissed - b.boundMissed ||
    a.boundDelayMs - b.boundDelayMs
  );
}

// Sequential alignment advances a shared voice cursor. Sort bound voiceovers in clipIndex
// order, and only interleave standalone voiceovers differently from that baseline when the
// complete resulting schedule strictly improves alignment or truncation without worsening
// any bound-dialogue or truncation metric. Pre-timed tracks, music and effects stay in place.
export async function orderIndexedVoiceovers<
  T extends { path: string; role?: string; clipIndex?: number; startSec?: number },
>(tracks: T[], clips: StitchClipInput[]): Promise<T[]> {
  const isVoice = (track: T) => track.role === 'voiceover' && track.startSec === undefined;
  const voices = tracks.filter(isVoice);
  if (voices.length < 2 || !voices.some(track => track.clipIndex !== undefined)) return tracks;

  const boundSorted = voices
    .filter(track => track.clipIndex !== undefined)
    .sort((a, b) => a.clipIndex! - b.clipIndex!);
  const standalone = voices.filter(track => track.clipIndex === undefined);

  let nextBound = 0;
  const baseline = voices.map(track => (track.clipIndex !== undefined ? boundSorted[nextBound++] : track));
  if (standalone.length === 0) {
    let nextVoice = 0;
    return tracks.map(track => (isVoice(track) ? baseline[nextVoice++] : track));
  }

  const { starts, ends, totalSec } = await clipTimeline(clips);
  const rawDurs = new Map<T, number>();
  await Promise.all(voices.map(async track => rawDurs.set(track, await rawVoiceoverDurationSec(track.path))));

  const baseMetrics = simulateVoiceovers(baseline, starts, ends, totalSec, rawDurs);
  let bestOrder = baseline;
  let bestMetrics = baseMetrics;
  let visited = 0;
  const maxCandidates = 2000;
  const current: T[] = [];

  const search = (bIdx: number, sIdx: number) => {
    if (visited >= maxCandidates) return;
    if (bIdx === boundSorted.length && sIdx === standalone.length) {
      visited++;
      const metrics = simulateVoiceovers(current, starts, ends, totalSec, rawDurs);
      if (isParetoAdmissible(metrics, baseMetrics) && compareMetrics(metrics, bestMetrics) < 0) {
        bestMetrics = metrics;
        bestOrder = [...current];
      }
      return;
    }
    if (sIdx < standalone.length) {
      current.push(standalone[sIdx]);
      search(bIdx, sIdx + 1);
      current.pop();
    }
    if (bIdx < boundSorted.length) {
      current.push(boundSorted[bIdx]);
      search(bIdx + 1, sIdx);
      current.pop();
    }
  };
  search(0, 0);

  let nextVoice = 0;
  return tracks.map(track => (isVoice(track) ? bestOrder[nextVoice++] : track));
}
