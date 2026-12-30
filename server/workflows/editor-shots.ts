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

async function clipTimeline(clips: StitchClipInput[]): Promise<{ starts: number[]; totalSec: number }> {
  const starts: number[] = [];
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
  }
  return { starts, totalSec: Number(cursor.toFixed(3)) };
}

async function voiceoverDurationSec(filePath: string): Promise<number> {
  try {
    const probe = await probeMedia(filePath);
    return Math.max(0.5, probe.durationSec > 0 ? probe.durationSec : 3);
  } catch {
    // fail-open: match alignSequentialAudioTracks 3s fallback when media probing fails
    return 3;
  }
}

// Sequential alignment advances a shared voice cursor. Order all voiceover tracks by
// effective clip slot — keeping bound voiceovers on their clipIndex while assigning
// standalone voiceovers to the earliest unclaimed clip slot whose remaining gap fits
// before the next bound voiceover (without cutting off dialogue past total video length) —
// and leave pre-timed tracks, music and sound effects in their original places.
export async function orderIndexedVoiceovers<
  T extends { path: string; role?: string; clipIndex?: number; startSec?: number },
>(tracks: T[], clips: StitchClipInput[]): Promise<T[]> {
  const isVoice = (track: T) => track.role === 'voiceover' && track.startSec === undefined;
  const voices = tracks.filter(isVoice);
  if (voices.length < 2 || !voices.some(track => track.clipIndex !== undefined)) return tracks;
  if (!voices.some(track => track.clipIndex === undefined)) {
    const sorted = [...voices].sort((a, b) => a.clipIndex! - b.clipIndex!);
    let nextVoice = 0;
    return tracks.map(track => (isVoice(track) ? sorted[nextVoice++] : track));
  }

  const { starts, totalSec } = await clipTimeline(clips);
  const durs = new Map<T, number>();
  await Promise.all(voices.map(async track => durs.set(track, await voiceoverDurationSec(track.path))));

  const boundBySlot = new Map<number, T[]>();
  for (const track of voices) {
    if (track.clipIndex === undefined) continue;
    const list = boundBySlot.get(track.clipIndex) ?? [];
    list.push(track);
    boundBySlot.set(track.clipIndex, list);
  }
  const claimed = new Set(boundBySlot.keys());
  const boundSlots = [...claimed].sort((a, b) => a - b);

  const advanceThroughBounds = (cur: number, fromSlot: number, toSlot: number): number => {
    let next = cur;
    for (const idx of boundSlots) {
      if (idx < fromSlot || idx >= toSlot) continue;
      for (const bound of boundBySlot.get(idx) ?? []) {
        const start = Math.max(next, starts[idx] ?? next);
        next = start + (durs.get(bound) ?? 3);
      }
    }
    return next;
  };

  let minSlot = 0;
  let cursor = 0;

  const chooseSlot = (track: T): number => {
    const dur = durs.get(track) ?? 3;
    let firstUnclaimed: number | undefined;
    let firstUnclaimedCursor = cursor;
    let scanCursor = cursor;
    let scanFrom = minSlot;

    for (let slot = minSlot; ; slot++) {
      scanCursor = advanceThroughBounds(scanCursor, scanFrom, slot);
      scanFrom = slot;
      if (claimed.has(slot)) continue;
      const slotStart = starts[slot] !== undefined ? Math.max(scanCursor, starts[slot]) : scanCursor;
      if (firstUnclaimed === undefined) {
        firstUnclaimed = slot;
        firstUnclaimedCursor = slotStart + dur;
      }
      const nextBound = boundSlots.find(idx => idx > slot);
      if (nextBound === undefined) {
        if (slotStart + dur <= totalSec + 1e-6 || firstUnclaimed === slot) {
          minSlot = slot + 1;
          cursor = slotStart + dur;
          return slot;
        }
        minSlot = firstUnclaimed + 1;
        cursor = firstUnclaimedCursor;
        return firstUnclaimed;
      }
      const nextBoundStart = starts[nextBound];
      if (nextBoundStart === undefined || slotStart + dur <= nextBoundStart + 1e-6) {
        minSlot = slot + 1;
        cursor = slotStart + dur;
        return slot;
      }
    }
  };

  const entries = voices.map((track, order) => ({
    track,
    order,
    slot: track.clipIndex !== undefined ? track.clipIndex : chooseSlot(track),
  }));
  const ordered = entries
    .sort((a, b) => a.slot - b.slot || a.order - b.order)
    .map(entry => entry.track);
  let nextVoice = 0;
  return tracks.map(track => (isVoice(track) ? ordered[nextVoice++] : track));
}
