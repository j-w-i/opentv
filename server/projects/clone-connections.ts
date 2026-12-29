import { randomUUID } from 'node:crypto';
import { remapGroups, type CanvasGraph } from '../../shared/canvas-groups.ts';
import type { CanvasNode } from '../../shared/types.ts';

export function cloneConnections(source: CanvasGraph, idMap: Map<string, string>) {
  const edges = source.edges
    .filter((edge) => idMap.has(edge.source) && idMap.has(edge.target))
    .map((edge) => ({
      ...structuredClone(edge),
      id: `edge-${randomUUID().slice(0, 8)}`,
      source: idMap.get(edge.source)!,
      target: idMap.get(edge.target)!,
      animated: false,
    }));

  return { edges, groups: remapGroups(source.groups, idMap) };
}

export function remapScriptShots(nodes: CanvasNode[], idMap: ReadonlyMap<string, string>): void {
  for (const { data } of nodes) {
    for (const shot of data.scriptShots ?? []) {
      const hadVisual = Boolean(shot.imageNodeId || shot.videoNodeId);
      if (shot.imageNodeId) {
        const mapped = idMap.get(shot.imageNodeId);
        if (mapped) shot.imageNodeId = mapped;
        else delete shot.imageNodeId;
      }
      if (shot.videoNodeId) {
        const mapped = idMap.get(shot.videoNodeId);
        if (mapped) shot.videoNodeId = mapped;
        else delete shot.videoNodeId;
      }
      if (hadVisual && !shot.imageNodeId && !shot.videoNodeId) {
        shot.visualBindingDetached = true;
      }
      if (shot.audioNodeId) {
        const mapped = idMap.get(shot.audioNodeId);
        if (mapped) shot.audioNodeId = mapped;
        else delete shot.audioNodeId;
      }
    }
  }
}
