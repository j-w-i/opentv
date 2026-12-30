import type { AssetRef, CanvasNode, ProjectMetadata, VideoOrder } from '../../shared/types.ts';

export interface FalBatchResume {
  batchId: string;
  startIndex: number;
  savedRefs: AssetRef[];
}

function savedOrderAssets(order: VideoOrder, node: CanvasNode): AssetRef[] | undefined {
  const history = node.data.takeHistory ?? [];
  const take = history.find(item => item.id === order.take.id);
  if (!take) return undefined;
  const assets = order.take.outputAssets?.length ? order.take.outputAssets : take.outputAssets;
  return assets?.length ? assets : undefined;
}

/**
 * Inspect persisted Fal video orders for an incomplete unchanged batch so a retry
 * (or confirmed replacement of an uncertain item) keeps completed takes available
 * and generates only the remaining missing videos.
 */
export function falBatchResumeState(
  project: ProjectMetadata,
  node: CanvasNode,
  canvasId: string,
  inputKey: string,
  prompt: string,
  batchCount: number,
  supersededOrder?: VideoOrder,
): FalBatchResume | undefined {
  if (batchCount < 2) return undefined;
  const orders = project.videoOrders?.filter(o => o.canvasId === canvasId && o.nodeId === node.id && o.fal);
  if (!orders?.length) return undefined;

  let batchId: string | undefined;
  if (supersededOrder?.fal) {
    if (supersededOrder.fal.total !== batchCount || supersededOrder.inputKey !== inputKey ||
        supersededOrder.take.prompt !== prompt) {
      return undefined;
    }
    if (node.data.providerId && supersededOrder.compatible?.providerId &&
        node.data.providerId !== supersededOrder.compatible.providerId) {
      return undefined;
    }
    batchId = supersededOrder.fal.batchId;
  } else {
    const last = orders.findLast(o => !(!o.taskId && o.status === 'failed'));
    if (!last?.fal || last.supersededBy || last.fal.total !== batchCount ||
        last.inputKey !== inputKey || last.take.prompt !== prompt) {
      return undefined;
    }
    if (node.data.providerId && last.compatible?.providerId &&
        node.data.providerId !== last.compatible.providerId) {
      return undefined;
    }
    batchId = last.fal.batchId;
  }

  const replacingIds = new Set<string>();
  for (let cur = supersededOrder; cur && !replacingIds.has(cur.id); ) {
    replacingIds.add(cur.id);
    const parentId = cur.fal?.replaces;
    cur = parentId ? orders.find(o => o.id === parentId) : undefined;
  }
  const batchOrders = orders.filter(o => o.fal?.batchId === batchId && !o.supersededBy && !replacingIds.has(o.id));
  if (batchOrders.some(o => o.status === 'pending' || o.status === 'succeeded')) return undefined;

  const savedByIndex = new Map<number, VideoOrder>();
  for (const order of batchOrders) {
    if (order.status === 'saved' && order.fal) savedByIndex.set(order.fal.index, order);
  }

  const history = node.data.takeHistory ?? [];
  const savedRefs: AssetRef[] = [];
  let completedItems = 0;
  let maxTakeIndex = -1;
  for (let index = 0; index < batchCount; index++) {
    const saved = savedByIndex.get(index);
    if (!saved) break;
    const assets = savedOrderAssets(saved, node);
    if (!assets) return undefined;
    const takeIdx = history.findIndex(item => item.id === saved.take.id);
    if (takeIdx < 0) return undefined;
    maxTakeIndex = Math.max(maxTakeIndex, takeIdx);
    savedRefs.push(...assets);
    completedItems++;
  }

  if (completedItems === 0 || completedItems >= batchCount) return undefined;
  // If a newer unrelated take was appended after this batch's completed takes, start fresh.
  if (maxTakeIndex >= 0 && maxTakeIndex < history.length - 1) return undefined;
  return { batchId, startIndex: completedItems, savedRefs };
}

/**
 * Compute delivery mode and prior saved batch assets when recovering a persisted
 * Fal video order. Superseded orders stay history-only; the final item of a batch
 * restores alongside any completed earlier items in the same batch.
 */
export function falBatchRecovery(
  project: ProjectMetadata,
  order: VideoOrder,
  node: CanvasNode,
): { historyOnly: boolean; prior?: AssetRef[] } {
  const fal = order.fal;
  if (!fal || order.supersededBy) return { historyOnly: Boolean(order.supersededBy) };
  if (fal.index === 0 || fal.index + 1 !== fal.total) return { historyOnly: false };

  const savedByIndex = new Map<number, VideoOrder>();
  for (const item of project.videoOrders ?? []) {
    if (item.canvasId === order.canvasId && item.nodeId === order.nodeId &&
        item.fal?.batchId === fal.batchId && !item.supersededBy && item.status === 'saved') {
      savedByIndex.set(item.fal.index, item);
    }
  }
  const prior: AssetRef[] = [];
  for (let index = 0; index < fal.index; index++) {
    const saved = savedByIndex.get(index);
    const assets = saved && savedOrderAssets(saved, node);
    if (!assets) return { historyOnly: false };
    prior.push(...assets);
  }
  return { historyOnly: false, prior };
}

export function shouldContinueFalBatch(order: VideoOrder, switched: boolean, batchCount: number): boolean {
  return Boolean(
    order.fal && order.status !== 'failed' && !order.supersededBy && !switched &&
    order.fal.total === batchCount && order.fal.index + 1 < batchCount,
  );
}

export function buildFalVideoOrder(
  base: VideoOrder,
  falUrls: { statusUrl: string; responseUrl: string } | undefined,
  batchId: string,
  index: number,
  total: number,
  replaces?: string,
): { order: VideoOrder; rejectedProvisional: boolean; shouldSupersede: boolean } {
  if (base.compatible?.protocol !== 'fal-video') {
    return { order: base, rejectedProvisional: false, shouldSupersede: true };
  }
  const order: VideoOrder = {
    ...base,
    fal: { ...falUrls, batchId, index, total, ...(replaces ? { replaces } : {}) },
  };
  if (!base.taskId && base.status === 'failed') {
    return { order: { ...order, status: 'failed', waitTimedOut: undefined }, rejectedProvisional: true, shouldSupersede: false };
  }
  return { order, rejectedProvisional: false, shouldSupersede: false };
}
