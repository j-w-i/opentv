import type { CanvasDocument, ScriptShot } from '../../shared/types.ts';
import { clipBounds } from '../media/clip-timing.ts';
import { probeMedia, type StitchClipInput } from '../media/ffmpeg.ts';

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

  const hasVisual = (shot: ScriptShot) => shot.videoNodeId || shot.imageNodeId;
  const boundIndex = (shot: ScriptShot) =>
    clipIndex.get(shot.videoNodeId ?? '') ?? clipIndex.get(shot.imageNodeId ?? '');
  const matched = new Map<number, ScriptShot>();
  // Only a direct editor edge supplies a position for a detached shot.
  const bind = (shot: ScriptShot, position?: number) => {
    const index = hasVisual(shot) ? boundIndex(shot) : position;
    if (index !== undefined && index < clipNodeIds.length && !matched.has(index)) {
      matched.set(index, shot);
    }
  };
  if (connectedShots.length) {
    // An explicitly bound shot takes priority over a detached shot at that same clip.
    const claimed = new Set(connectedShots.map(boundIndex));
    connectedShots.forEach((shot, position) => {
      if (hasVisual(shot) || !shot.visualBindingDetached || !claimed.has(position)) bind(shot, position);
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

/** Recordings of detached shots that no exported clip shows. Scripts outside this export have no say. */
export function omittedEditorVoiceovers(
  canvas: CanvasDocument,
  connectedShots: ScriptShot[],
  matchedShots: EditorShot[],
  audioNodeIdToClipIndex: ReadonlyMap<string, number>,
): Set<string | undefined> {
  const scripts = connectedShots.length ? [connectedShots]
    : canvas.nodes.map(n => n.data.scriptShots ?? []).filter(shots => shots.some(shot => matchedShots.includes(shot)));
  return new Set((matchedShots.length ? scripts.flat() : [])
    .filter(shot => shot.visualBindingDetached && !audioNodeIdToClipIndex.has(shot.audioNodeId ?? ''))
    .map(shot => shot.audioNodeId));
}

export interface VoiceoverLine {
  ms: number;
  /** Clip whose picture and caption the recording belongs to. Standalone narration has none. */
  clipIndex?: number;
  /** End of the last manually timed caption, in milliseconds from the start of that clip. */
  captionMs?: number;
}

interface VoiceoverPlan<T> {
  lines: Map<T, { start: number; late: number; lost: number }>;
  unheard: number;
  lost: number;
  late: number;
  packed: number;
  /** Every recording plays in full, and delayed dialogue within its caption. A loss of 50 ms in all is inaudible. */
  whole: boolean;
}

/** Automatic captions leave the screen 150 ms before the cut, but stay for at least 800 ms. */
const captionEnd = ({ clipIndex, captionMs }: VoiceoverLine, bounds: number[]) => {
  const [start, cut] = bounds.slice(clipIndex, clipIndex! + 2);
  return Math.min(cut, captionMs === undefined ? Math.max(start + 800, cut - 150) : start + captionMs);
};

/** Plays `order` one recording at a time, as `alignSequentialAudioTracks` does. All times are milliseconds. */
function playInOrder<T extends VoiceoverLine>(order: T[], bounds: number[], pack: boolean): VoiceoverPlan<T> {
  const plan: VoiceoverPlan<T> = { lines: new Map(), unheard: 0, lost: 0, late: 0, packed: 0, whole: true };
  const end = bounds.at(-1)!;
  let next = -1;
  let before = 0;
  let slot = 0;
  let free = 0;
  let left = order.reduce((sum, line) => sum + line.ms, 0);
  for (const [index, line] of order.entries()) {
    const due = line.clipIndex === undefined ? undefined : bounds[line.clipIndex];
    let start = Math.max(free, due ?? (slot < bounds.length - 1 ? bounds[slot] : free));
    // Narration normally waits for the next picture. Packing starts it early when the rest would not fit,
    // or when the wait would hold up the dialogue that follows.
    if (pack && due === undefined && start > free) {
      if (next <= index) {
        before = 0;
        for (next = index; next < order.length && order[next].clipIndex === undefined; next++) before += Math.max(500, order[next].ms);
      }
      if (start + left > end || (next < order.length && start + before > bounds[order[next].clipIndex!])) {
        start = free;
        plan.packed++;
      }
    }
    const late = start - (due ?? start);
    const lost = Math.min(line.ms, Math.max(0, start + line.ms - end));
    plan.lines.set(line, { start, late, lost });
    plan.late += late;
    plan.lost += lost;
    if (lost > line.ms * 0.6) plan.unheard++;
    if (plan.lost > 50 || (late && start + line.ms - lost > captionEnd(line, bounds))) plan.whole = false;
    if (due === undefined) before -= Math.max(500, line.ms);
    left -= line.ms;
    free = start + Math.max(500, line.ms);
    slot = line.clipIndex === undefined ? slot + 1 : Math.max(slot, line.clipIndex + 1);
  }
  return plan;
}

/**
 * Whether `next` may replace the canvas order. Silence and lost sync are both counted in milliseconds:
 * - It never loses more narration in total, and never leaves more recordings mostly (over 60%) unheard.
 * - Bound dialogue is delayed only if it still finishes within its clip and caption, and either everything is
 *   then heard with its caption or it saves more narration than the delay itself. The delay is at most
 *   500 ms, unless everything then fits or a recording is rescued.
 * - Only to rescue a recording that is otherwise mostly unheard may dialogue run past its automatic caption,
 *   up to the end of its clip, or any recording give up its tail: at most 35% of it and 500 ms.
 */
function mayReplace<T extends VoiceoverLine>(next: VoiceoverPlan<T>, base: VoiceoverPlan<T>, bounds: number[]): boolean {
  const rescues = next.unheard < base.unheard;
  let delay = 0;
  for (const [line, { start, late, lost }] of next.lines) {
    const was = base.lines.get(line)!;
    if (lost - was.lost > (rescues ? Math.min(500, line.ms * 0.35) : 0)) return false;
    if (late <= was.late) continue;
    delay += late - was.late;
    const latest = rescues && line.captionMs === undefined ? bounds[line.clipIndex! + 1] : captionEnd(line, bounds);
    if (start + line.ms - lost > latest || (late - was.late > 500 && next.lost > 50 && !rescues)) return false;
  }
  return next.unheard <= base.unheard && next.lost <= base.lost &&
    (!delay || (next.whole && !base.whole) || delay < base.lost - next.lost);
}

const SEARCH_WORK = 100_000;

/**
 * Start of each recording, in playing order. `base` is the canvas order with bound lines sorted by clip;
 * it stays unless another way to interleave standalone narration is worth it under `mayReplace`.
 */
export function planVoiceovers<T extends VoiceoverLine>(base: T[], bounds: number[]): Array<[T, number]> {
  const current = playInOrder(base, bounds, false);
  const better = (plan: VoiceoverPlan<T>, than: VoiceoverPlan<T>) =>
    (plan.unheard - than.unheard || Number(than.whole) - Number(plan.whole) ||
      plan.lost + plan.late - than.lost - than.late || plan.packed - than.packed) < 0;
  // Each search stops after so many placed recordings, so a long export does not hold up other requests.
  let work = SEARCH_WORK;
  const improve = (best: VoiceoverPlan<T>, order: T[]) => {
    for (const pack of work > 0 ? [false, true] : []) {
      work -= order.length;
      const plan = playInOrder(order, bounds, pack);
      if (better(plan, best) && mayReplace(plan, current, bounds)) best = plan;
    }
    return best;
  };

  const standalone = base.filter(line => line.clipIndex === undefined);
  const bound = base.filter(line => line.clipIndex !== undefined);
  let best = improve(current, base);
  // Start from narration that fills the time before each dialogue, in case the search below ends early.
  const waiting = [...standalone];
  let free = 0;
  best = improve(best, [...bound.flatMap(line => {
    const first = waiting.findIndex(({ ms }) => (free += Math.max(500, ms)) > bounds[line.clipIndex!]);
    const ahead = waiting.splice(0, first < 0 ? waiting.length : first);
    free = bounds[line.clipIndex!] + Math.max(500, line.ms);
    return [...ahead, line];
  }), ...waiting]);
  let tries = 5000;
  const interleave = (order: T[], a: T[], b: T[]) => {
    if (tries-- < 0 || (work -= base.length) <= 0) return;
    if (!a.length || !b.length) {
      best = improve(best, [...order, ...a, ...b]);
      return;
    }
    interleave([...order, a[0]], a.slice(1), b);
    interleave([...order, b[0]], a, b.slice(1));
  };
  interleave([], standalone, bound);

  // Standalone recordings change places only if their own order costs audible narration, or needs much
  // delay to keep it. Tries every choice of gaps between the dialogue, then single moves and swaps.
  let placed = best;
  tries = 5000;
  work = SEARCH_WORK;
  const place = (gaps: T[][], next: number) => {
    if (tries-- < 0 || (work -= bound.length) <= 0) return;
    if (next === standalone.length) {
      placed = improve(placed, gaps.flatMap((gap, i) => [...gap, ...bound.slice(i, i + 1)]));
      return;
    }
    for (const i of gaps.keys()) place(gaps.with(i, [...gaps[i], standalone[next]]), next + 1);
  };
  const reorder = current.lost > 50 && best.lost + best.late > 50;
  if (reorder) place(Array.from({ length: bound.length + 1 }, () => []), 0);
  for (let moved of reorder ? [placed, current] : []) {
    work = SEARCH_WORK;
    for (let previous; previous !== moved && work > 0;) {
      previous = moved;
      for (const line of standalone) {
        const order = [...moved.lines.keys()];
        const from = order.indexOf(line);
        for (let at = 0; at < order.length && work > 0; at++) {
          moved = improve(moved, order.toSpliced(from, 1).toSpliced(at, 0, line));
          if (order[at].clipIndex === undefined) moved = improve(moved, order.with(from, order[at]).with(at, line));
        }
      }
    }
    if (better(moved, best) &&
      (moved.unheard < best.unheard || best.lost - moved.lost > 50 || best.late - moved.late > 500 ||
        (moved.whole && !best.whole))) best = moved;
  }
  return Array.from(best.lines, ([line, { start }]) => [line, start]);
}

// Fixes every voiceover start before alignment, so the export plays the schedule chosen here.
export async function orderIndexedVoiceovers<
  T extends { path: string; role?: string; clipIndex?: number; startSec?: number },
>(tracks: T[], clips: StitchClipInput[], signal?: AbortSignal, keepClipAudio = true, shots: EditorShot[] = []): Promise<T[]> {
  const pending = tracks.filter(track => track.role === 'voiceover' && track.startSec === undefined);
  const bound = pending.filter(track => track.clipIndex !== undefined).sort((a, b) => a.clipIndex! - b.clipIndex!);
  if (pending.length < 2 || !bound.length) return tracks;

  let planned = pending.map(track => track.clipIndex === undefined ? track : bound.shift()!);
  // Without a measured timeline, keep the canvas order and let alignment place it.
  const bounds = await clipBounds(clips, file => probeMedia(file, signal), keepClipAudio, true, signal);
  if (bounds) {
    const lines: Array<VoiceoverLine & { track: T }> = [];
    for (const track of planned) {
      signal?.throwIfAborted();
      // fail-open: like alignment, assume 3 s for a recording that cannot be measured
      const probe = await probeMedia(track.path, signal).catch(() => undefined);
      const { clipIndex } = track;
      const captions = shots[clipIndex ?? -1]?.lines?.filter(line => line.text.trim()).map(line => line.endSec) ?? [];
      lines.push({
        track, clipIndex, ms: Math.round((probe?.durationSec || 3) * 1000),
        ...(captions.length ? { captionMs: Math.round(Math.max(...captions) * 1000) } : {}),
      });
    }
    signal?.throwIfAborted();
    planned = planVoiceovers(lines, bounds.map(sec => Math.round(sec * 1000))).map(([{ track, ms }, start]) => (
      { ...track, startSec: start / 1000, scheduledEndSec: (start + Math.max(500, ms)) / 1000 }));
  }
  return tracks.map(track => pending.includes(track) ? planned.shift()! : track);
}
