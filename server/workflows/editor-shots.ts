import type { CanvasDocument, ScriptShot } from '../../shared/types.ts';
import { resolveClipPlaybackDurationSec } from '../media/clip-timing.ts';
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

async function clipTimeline(
  clips: StitchClipInput[],
  keepClipAudio = true,
): Promise<{ starts: number[]; ends: number[]; totalSec: number } | null> {
  const starts: number[] = [];
  const ends: number[] = [];
  let cursor = 0;
  for (const clip of clips) {
    starts.push(Number(cursor.toFixed(3)));
    const dur = await resolveClipPlaybackDurationSec(clip, probeMedia, {
      requireVideoProbe: true,
      keepClipAudio,
    });
    if (dur === null) return null;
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

interface ScheduleMetrics<T> {
  lb: number;
  lt: number;
  ls: number;
  bt: number;
  tr: number;
  bm: number;
  bs: number;
  bd: number;
  pbd: Map<T, number>;
  pbt: Map<T, number>;
  pbs: Map<T, number>;
  pbm: Set<T>;
  pk: number;
  st: Map<T, number>;
}

function simulateVoiceovers<T extends { clipIndex?: number }>(
  order: readonly T[],
  starts: readonly number[],
  ends: readonly number[],
  total: number,
  durs: ReadonlyMap<T, number>,
  pack: boolean,
): ScheduleMetrics<T> {
  let vi = 0, cur = 0, lb = 0, lt = 0, ls = 0, bt = 0, tr = 0, bm = 0, bs = 0, bd = 0, pk = 0;
  const pbd = new Map<T, number>(), pbt = new Map<T, number>(), pbs = new Map<T, number>(), pbm = new Set<T>(), st = new Map<T, number>();

  for (let i = 0; i < order.length; i++) {
    const t = order[i];
    const ms = t.clipIndex !== undefined ? starts[t.clipIndex] : undefined;
    let s = Math.max(cur, ms ?? starts[vi] ?? cur);
    const d = durs.get(t) ?? 3;

    if (pack && t.clipIndex === undefined && cur < s - 1e-6) {
      let rem = d;
      for (let j = i + 1; j < order.length && order[j].clipIndex === undefined; j++) {
        rem += Math.max(0.5, durs.get(order[j]) ?? 3);
      }
      if (s + rem > total + 1e-6) {
        const ps = Number(cur.toFixed(3));
        const nb = order.slice(i + 1).find(x => x.clipIndex !== undefined);
        const nbs = nb ? starts[nb.clipIndex!] : undefined;
        if (nbs === undefined || ps + Math.max(0.5, d) <= nbs + 1e-6) {
          s = ps;
          pk++;
        }
      }
    }

    st.set(t, Number(s.toFixed(3)));
    const ae = Math.min(s + d, total);
    if (s >= total - 1e-6) {
      lt++;
      if (t.clipIndex !== undefined) lb++;
    }
    if (Math.max(0, ae - s) < Math.min(0.5, d) - 1e-6) ls++;
    const ov = Math.round(Math.max(0, s + d - total) * 1000);
    tr += ov;
    if (t.clipIndex !== undefined && ms !== undefined) {
      bt += ov;
      pbt.set(t, ov);
      const dm = Math.round(Math.max(0, s - ms) * 1000);
      bd += dm;
      pbd.set(t, dm);
      const ce = ends[t.clipIndex];
      if (ce !== undefined) {
        const capEnd = Math.min(ce, ms + Math.max(0.8, ce - ms - 0.15));
        const sp = Math.round(Math.max(0, ae - ce) * 1000);
        bs += sp;
        pbs.set(t, sp);
        if (s >= capEnd - 1e-6) {
          bm++;
          pbm.add(t);
        }
      }
    }
    cur = s + Math.max(0.5, d);
    vi = t.clipIndex !== undefined ? Math.max(vi, t.clipIndex + 1) : vi + 1;
  }
  return { lb, lt, ls, bt, tr, bm, bs, bd, pbd, pbt, pbs, pbm, pk, st };
}

function isParetoAdmissible<T>(c: ScheduleMetrics<T>, b: ScheduleMetrics<T>, durs: ReadonlyMap<T, number>): boolean {
  if (c.lb > b.lb || c.lt > b.lt || c.ls > b.ls || c.tr > b.tr || c.bm > b.bm || c.bs > b.bs) return false;
  const rescues = c.lb < b.lb || c.lt < b.lt || c.ls < b.ls;
  if (!rescues && (c.bt > b.bt || c.bd > b.bd)) return false;
  for (const [t, bd] of b.pbd) {
    if (!b.pbm.has(t) && c.pbm.has(t)) return false;
    if ((c.pbs.get(t) ?? 0) > (b.pbs.get(t) ?? 0)) return false;
    const btDiff = (c.pbt.get(t) ?? 0) - (b.pbt.get(t) ?? 0);
    if (btDiff > 0 && (!rescues || btDiff > Math.round((durs.get(t) ?? 3) * 350))) return false;
    if (!rescues && bd === 0 && (c.pbd.get(t) ?? 0) > 0) return false;
  }
  return true;
}

function compareMetrics<T>(a: ScheduleMetrics<T>, b: ScheduleMetrics<T>): number {
  return a.lb - b.lb || a.lt - b.lt || a.ls - b.ls || a.bm - b.bm || a.bs - b.bs || a.tr - b.tr || a.bt - b.bt || a.bd - b.bd || a.pk - b.pk;
}

// Sort bound voiceovers by clipIndex; interleave/pack standalone narration when it strictly
// improves survival or alignment without pushing any in-clip bound line out of its clip.
export async function orderIndexedVoiceovers<
  T extends { path: string; role?: string; clipIndex?: number; startSec?: number },
>(tracks: T[], clips: StitchClipInput[], keepClipAudio = true): Promise<T[]> {
  const isV = (t: T) => t.role === 'voiceover' && t.startSec === undefined;
  const vs = tracks.filter(isV);
  if (vs.length < 2 || !vs.some(t => t.clipIndex !== undefined)) return tracks;

  const bs = vs.filter(t => t.clipIndex !== undefined).sort((a, b) => a.clipIndex! - b.clipIndex!);
  const ss = vs.filter(t => t.clipIndex === undefined);
  let nb = 0;
  const base = vs.map(t => (t.clipIndex !== undefined ? bs[nb++] : t));
  const replace = (list: T[]) => {
    let i = 0;
    return tracks.map(t => (isV(t) ? list[i++] : t));
  };
  if (!ss.length) return replace(base);

  const tl = await clipTimeline(clips, keepClipAudio);
  if (!tl) return replace(base);
  const durs = new Map<T, number>();
  await Promise.all(vs.map(async t => durs.set(t, await rawVoiceoverDurationSec(t.path))));

  const bm = simulateVoiceovers(base, tl.starts, tl.ends, tl.totalSec, durs, false);
  let best = base, bestM = bm, seen = 0;
  const cur: T[] = [];
  const consider = (ord: readonly T[]) => {
    for (const pack of [false, true]) {
      const m = simulateVoiceovers(ord, tl.starts, tl.ends, tl.totalSec, durs, pack);
      if (isParetoAdmissible(m, bm, durs) && compareMetrics(m, bestM) < 0) {
        bestM = m;
        best = [...ord];
      }
    }
  };
  consider(base);
  const dfs = (bi: number, si: number) => {
    if (seen >= 2000) return;
    if (bi === bs.length && si === ss.length) {
      seen++;
      consider(cur);
      return;
    }
    if (si < ss.length) { cur.push(ss[si]); dfs(bi, si + 1); cur.pop(); }
    if (bi < bs.length) { cur.push(bs[bi]); dfs(bi + 1, si); cur.pop(); }
  };
  dfs(0, 0);

  return replace(best.map(t => {
    const startSec = bestM.st.get(t);
    if (startSec === undefined) return t;
    const scheduledEndSec = Number((startSec + Math.max(0.5, durs.get(t) ?? 3)).toFixed(3));
    return { ...t, startSec, scheduledEndSec };
  }));
}
