import type { CanvasDocument, ScriptShot } from '../../shared/types.ts';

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

// Sequential alignment advances a shared voice cursor. Order all voiceover tracks by
// effective clip slot — keeping bound voiceovers on their clipIndex while assigning
// standalone voiceovers to the earliest unclaimed clip slots in relative order — and
// leave pre-timed tracks, music and sound effects in their original places.
export function orderIndexedVoiceovers<T extends { role?: string; clipIndex?: number; startSec?: number }>(tracks: T[]): T[] {
  const isVoice = (track: T) => track.role === 'voiceover' && track.startSec === undefined;
  const voices = tracks.filter(isVoice);
  if (voices.length < 2 || !voices.some(track => track.clipIndex !== undefined)) return tracks;
  const claimed = new Set(voices.flatMap(track => (track.clipIndex !== undefined ? [track.clipIndex] : [])));
  let nextOpen = 0;
  const nextUnclaimedSlot = () => {
    while (claimed.has(nextOpen)) nextOpen++;
    return nextOpen++;
  };
  const ordered = voices
    .map((track, order) => ({ track, order, slot: track.clipIndex ?? nextUnclaimedSlot() }))
    .sort((a, b) => a.slot - b.slot || a.order - b.order)
    .map(entry => entry.track);
  let nextVoice = 0;
  return tracks.map(track => (isVoice(track) ? ordered[nextVoice++] : track));
}
