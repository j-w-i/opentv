import type { AssetRef, CanvasNode, ProjectMetadata, VideoOrder } from '../../shared/types.ts';

export interface FalBatchResume {
  batchId: string;
  startIndex: number;
  savedRefs: AssetRef[];
}

function savedAssets(o: VideoOrder, n: CanvasNode): [AssetRef[], number] | undefined {
  const h = n.data.takeHistory ?? [];
  const idx = h.findIndex(t => t.id === o.take.id);
  if (idx < 0) return undefined;
  const a = o.take.outputAssets?.length ? o.take.outputAssets : h[idx].outputAssets;
  return a?.length ? [a, idx] : undefined;
}

function collectBatch(orders: VideoOrder[], n: CanvasNode, limit: number, partial: boolean) {
  const byIdx = new Map<number, VideoOrder>();
  for (const o of orders) if (o.status === 'saved' && o.fal) byIdx.set(o.fal.index, o);
  const refs: AssetRef[] = [];
  let done = 0, maxIdx = -1;
  for (let i = 0; i < limit; i++) {
    const s = byIdx.get(i);
    if (!s) { if (partial) break; return undefined; }
    const found = savedAssets(s, n);
    if (!found) return undefined;
    maxIdx = Math.max(maxIdx, found[1]);
    refs.push(...found[0]);
    done++;
  }
  return { refs, done, maxIdx };
}

export function falBatchResumeState(
  p: ProjectMetadata, n: CanvasNode, cId: string, inputKey: string, prompt: string, count: number, sup?: VideoOrder,
): FalBatchResume | undefined {
  if (count < 2) return undefined;
  const orders = p.videoOrders?.filter(o => o.canvasId === cId && o.nodeId === n.id && o.fal);
  if (!orders?.length) return undefined;
  const a = sup ?? orders.findLast(o => !(!o.taskId && o.status === 'failed'));
  if (!a?.fal || (!sup && a.supersededBy) || a.fal.total !== count || a.inputKey !== inputKey || a.take.prompt !== prompt ||
      (n.data.providerId && a.compatible?.providerId && n.data.providerId !== a.compatible.providerId)) {
    return undefined;
  }
  const skip = new Set<string>();
  for (let cur = sup; cur && !skip.has(cur.id); cur = cur.fal?.replaces ? orders.find(o => o.id === cur!.fal!.replaces) : undefined) {
    skip.add(cur.id);
  }
  const batch = orders.filter(o => o.fal?.batchId === a.fal!.batchId && !o.supersededBy && !skip.has(o.id));
  if (batch.some(o => o.status === 'pending' || o.status === 'succeeded')) return undefined;
  const res = collectBatch(batch, n, count, true);
  if (!res || res.done === 0 || res.done >= count || (res.maxIdx >= 0 && res.maxIdx < (n.data.takeHistory?.length ?? 0) - 1)) {
    return undefined;
  }
  return { batchId: a.fal.batchId, startIndex: res.done, savedRefs: res.refs };
}

export function falBatchRecovery(p: ProjectMetadata, o: VideoOrder, n: CanvasNode): { historyOnly: boolean; prior?: AssetRef[] } {
  const f = o.fal;
  if (!f || o.supersededBy) return { historyOnly: Boolean(o.supersededBy) };
  if (f.index === 0 || f.index + 1 !== f.total) return { historyOnly: false };
  const batch = (p.videoOrders ?? []).filter(x =>
    x.canvasId === o.canvasId && x.nodeId === o.nodeId && x.fal?.batchId === f.batchId && !x.supersededBy);
  const res = collectBatch(batch, n, f.index, false);
  return res ? { historyOnly: false, prior: res.refs } : { historyOnly: false };
}

export function shouldContinueFalBatch(o: VideoOrder, switched: boolean, count: number): boolean {
  return Boolean(o.fal && o.status !== 'failed' && !o.supersededBy && !switched && o.fal.total === count && o.fal.index + 1 < count);
}

export function buildFalVideoOrder(
  base: VideoOrder, falUrls: { statusUrl: string; responseUrl: string } | undefined,
  batchId: string, index: number, total: number, replaces?: string,
): { order: VideoOrder; rejectedProvisional: boolean; shouldSupersede: boolean } {
  if (base.compatible?.protocol !== 'fal-video') return { order: base, rejectedProvisional: false, shouldSupersede: true };
  const order: VideoOrder = { ...base, fal: { ...falUrls, batchId, index, total, ...(replaces ? { replaces } : {}) } };
  return !base.taskId && base.status === 'failed'
    ? { order: { ...order, status: 'failed', waitTimedOut: undefined }, rejectedProvisional: true, shouldSupersede: false }
    : { order, rejectedProvisional: false, shouldSupersede: false };
}
