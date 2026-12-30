import { knownFailure, VideoRecoveryAccessError } from './errors.ts';
import { hash } from 'node:crypto';
import timers from 'node:timers/promises';
import { markRemoteSubmission, UserJobCancellation } from '../job-cancellation.ts';
import type { ModelDescriptor, ModelModality, ProviderConfig, VideoOrder } from '../../shared/types.ts';
import { downloadMediaOutput, toAtlasMediaInput } from './atlascloud.ts';
import type { VideoOrderUpdate, VideoReceipt } from './media-recovery.ts';
import { isSubmissionRejected, videoChannelHash } from './video-submission.ts';

export const DEFAULT_FAL_QUEUE_URL = 'https://queue.fal.run';
export const DEFAULT_FAL_CATALOG_URL = 'https://api.fal.ai';

const CATALOG_TTL_MS = 15 * 60_000;
let cachedFalModels: { key: string; fetchedAt: number; models: ModelDescriptor[] } | null = null;

function falHeaders(apiKey: string, extra: Record<string, string> = {}): Record<string, string> {
  return {
    Authorization: `Key ${apiKey}`,
    'User-Agent': 'OpenTV/1.0',
    ...extra,
  };
}

function classifyFalCategory(category: string, id: string): ModelModality | null {
  const text = `${category} ${id}`.toLowerCase().replace(/_/g, '-');
  if (/to-text|transcri|speech-recognition|embedding|segmentation/.test(text)) return null;
  if (/text-to-speech|text-to-audio|text-to-music|sound-effect|sfx|kokoro|elevenlabs/.test(text)) return 'audio';
  if (/text-to-video|image-to-video|reference-to-video|video/.test(text)) return 'video';
  if (/text-to-image|image-to-image|flux|kontext/.test(text)) return 'image';
  return null;
}

export function falCatalogUrl(baseUrl?: string): string {
  const base = baseUrl?.trim().replace(/\/+$/, '');
  if (!base || base === DEFAULT_FAL_QUEUE_URL || base === 'https://rest.alpha.fal.ai') {
    return `${DEFAULT_FAL_CATALOG_URL}/v1/models`;
  }
  return `${base.replace(/\/v1$/, '')}/v1/models`;
}

export async function listFalModels(options: {
  apiKey?: string;
  baseUrl?: string;
  forceRefresh?: boolean;
  preview?: boolean;
  signal?: AbortSignal;
  onCatalogError?: (error: unknown) => void;
} = {}): Promise<ModelDescriptor[]> {
  const catalogUrl = falCatalogUrl(options.baseUrl);
  const key = hash('sha256', JSON.stringify([catalogUrl, options.apiKey]));
  const cached = !options.preview && !options.forceRefresh && cachedFalModels?.key === key ? cachedFalModels : null;
  if (cached && Date.now() - cached.fetchedAt < CATALOG_TTL_MS) return cached.models;

  const models: ModelDescriptor[] = [];
  let cursor = '';
  try {
    for (let page = 0; page < 2; page++) {
      const params = new URLSearchParams({ limit: '100', status: 'active' });
      if (cursor) params.set('cursor', cursor);
      const res = await fetch(`${catalogUrl}?${params}`, {
        headers: {
          'User-Agent': 'OpenTV/1.0',
          Accept: 'application/json',
          ...(options.apiKey ? { Authorization: `Key ${options.apiKey}` } : {}),
        },
        signal: options.signal ?? AbortSignal.timeout(12_000),
      });
      if (!res.ok) {
        void res.body?.cancel().catch(() => {});
        if (options.preview) throw new Error(`Catalog HTTP ${res.status}`);
        return [];
      }
      const body = (await res.json()) as { models?: any[]; next_cursor?: string };
      if (options.preview && !Array.isArray(body?.models)) throw new Error('Invalid model catalog.');
      const rows = Array.isArray(body?.models) ? body.models : [];
      for (const row of rows) {
        const id = typeof row?.endpoint_id === 'string' ? row.endpoint_id : typeof row?.id === 'string' ? row.id : '';
        if (!id) continue;
        const meta = row?.metadata ?? row;
        const catStr = [meta?.category, ...(Array.isArray(row?.categories) ? row.categories : []), ...(Array.isArray(row?.tags) ? row.tags : [])]
          .filter(Boolean)
          .join(' ');
        const modality = classifyFalCategory(catStr, id);
        if (!modality) continue;
        const label = String(meta?.display_name ?? row?.displayName ?? row?.name ?? id);
        models.push({
          id: `fal:${id}`,
          name: label,
          displayName: label,
          providerId: 'fal',
          providerKind: 'fal',
          modality,
          categories: [String(meta?.category || modality).toUpperCase()],
          description: typeof meta?.description === 'string' ? meta.description.slice(0, 300) : undefined,
          costTier: 'standard',
          priceLabel: 'Fal BYOK',
        });
      }
      if (!body.next_cursor) break;
      cursor = String(body.next_cursor);
    }
    if (!options.preview) cachedFalModels = { key, fetchedAt: Date.now(), models };
    return models;
  } catch (error) {
    options.onCatalogError?.(error);
    return cached?.models ?? [];
  }
}

function extractFalOutputs(result: any, modality: ModelModality): string[] {
  const raw =
    result?.outputs ??
    (modality === 'image'
      ? result?.images ?? result?.image
      : modality === 'video'
        ? result?.video ?? result?.videos
        : result?.audio ?? result?.audio_file ?? result?.audios);
  const list = Array.isArray(raw) ? raw : raw ? [raw] : [];
  return list
    .flatMap((item) =>
      typeof item === 'string'
        ? [item]
        : item && typeof item === 'object' && typeof (item as { url?: unknown }).url === 'string'
          ? [(item as { url: string }).url]
          : [],
    )
    .slice(0, 8);
}

function requestSignal(parent: AbortSignal | undefined, ms: number) {
  const timeout = AbortSignal.timeout(ms);
  return parent ? AbortSignal.any([parent, timeout]) : timeout;
}

interface FalSubmission {
  request_id?: string;
  status_url?: string;
  response_url?: string;
  cancel_url?: string;
}

async function cancelFalRequest(task: FalSubmission, status: URL, apiKey: string) {
  if (typeof task.cancel_url !== 'string' || typeof task.request_id !== 'string' || !task.request_id) return;
  const url = URL.parse(task.cancel_url);
  if (!url || url.origin !== status.origin || url.username || url.password) return;
  if (!/^[\w-]+$/.test(task.request_id) || !status.pathname.endsWith(`/requests/${task.request_id}/status`) ||
      url.pathname !== status.pathname.replace(/\/status$/, '/cancel')) return;

  try {
    // A 202 only requests cancellation. Even a completed task can race the PUT.
    // Keep the local stop independent of the provider's response.
    const response = await fetch(url.href, {
      method: 'PUT', headers: falHeaders(apiKey), redirect: 'error', signal: AbortSignal.timeout(2_000),
    });
    await response.body?.cancel();
  } catch {
    // fail-open: cleanup must never replace the original cancellation.
  }
}

function extractFalRequestId(submitted: FalSubmission, statusUrl: URL): string {
  if (typeof submitted.request_id === 'string' && submitted.request_id.trim()) {
    return submitted.request_id.trim();
  }
  return statusUrl.pathname.match(/\/requests\/([^/]+)\/status$/)?.[1] ?? '';
}

function trustedFalUrl(raw: string | undefined, expectedOrigin: string): URL | null {
  if (!raw) return null;
  const parsed = URL.parse(raw);
  if (!parsed || parsed.origin !== expectedOrigin || parsed.username || parsed.password) return null;
  return parsed;
}

function falGet(url: URL, apiKey: string, signal: AbortSignal | undefined, redirect?: RequestRedirect) {
  return fetch(url.href, {
    headers: falHeaders(apiKey),
    ...(redirect ? { redirect } : {}),
    signal: requestSignal(signal, 30_000),
  });
}

export async function generateFalMedia(opts: {
  apiKey: string;
  model: string;
  modality: Exclude<ModelModality, 'text'>;
  prompt: string;
  image?: string | Buffer;
  extraParams?: Record<string, unknown>;
  baseUrl?: string;
  timeoutMs?: number;
  signal?: AbortSignal;
  beforeSubmit?: () => Promise<void>;
  onSubmissionRejected?: () => Promise<void>;
  onAccepted?: (receipt: { requestId: string; statusUrl: string; responseUrl: string }) => Promise<void>;
  onCompleted?: () => Promise<void>;
  onFailed?: () => Promise<void>;
}): Promise<{ urls: string[]; requestId: string }> {
  const queueBase = (opts.baseUrl || DEFAULT_FAL_QUEUE_URL).replace(/\/$/, '');
  const modelId = opts.model.startsWith('fal:') ? opts.model.slice(4) : opts.model;
  const headers = falHeaders(opts.apiKey, { 'Content-Type': 'application/json' });

  const isElevenLabsSfx = /(?:^|\/)elevenlabs\/sound-effects(?:\/|$)/i.test(modelId);
  const isKokoro = /(?:^|\/)kokoro(?:[-_./]|$)/i.test(modelId);
  const useTextField = opts.modality === 'audio' && (isElevenLabsSfx || (modelId.includes('tts') && !isKokoro));

  const payload: Record<string, unknown> = {
    ...(opts.extraParams ?? {}),
    [useTextField ? 'text' : 'prompt']: opts.prompt,
  };
  if (opts.image) {
    payload.image_url = await toAtlasMediaInput(opts.image);
  }

  opts.signal?.throwIfAborted();
  await opts.beforeSubmit?.();
  if (opts.signal?.aborted) {
    await opts.onSubmissionRejected?.();
    opts.signal.throwIfAborted();
  }
  markRemoteSubmission(opts.signal);
  const submitRes = await fetch(`${queueBase}/${modelId}`, {
    method: 'POST',
    headers,
    body: JSON.stringify(payload),
    signal: requestSignal(opts.signal, 90_000),
  });
  if (!submitRes.ok) {
    if (isSubmissionRejected(submitRes.status)) {
      await opts.onSubmissionRejected?.();
    }
    const errText = await submitRes.text().catch(() => '');
    throw new Error(`fal submit HTTP ${submitRes.status}: ${errText.slice(0, 300)}`);
  }
  const submitted = (await submitRes.json()) as FalSubmission;
  if (!submitted.status_url || !submitted.response_url) {
    throw new Error('fal did not return queue status/response URLs');
  }
  const expectedOrigin = new URL(queueBase).origin;
  const statusUrl = trustedFalUrl(submitted.status_url, expectedOrigin);
  const responseUrl = trustedFalUrl(submitted.response_url, expectedOrigin);
  if (!statusUrl || !responseUrl) {
    throw new Error('fal returned untrusted queue URL');
  }
  const requestId = extractFalRequestId(submitted, statusUrl);
  if (opts.onAccepted) {
    if (!requestId) throw new Error('fal did not return a request ID');
    await opts.onAccepted({ requestId, statusUrl: statusUrl.href, responseUrl: responseUrl.href });
  }

  const deadline = Date.now() + (opts.timeoutMs ?? (opts.modality === 'video' ? 300_000 : 180_000));
  let generationError: unknown;
  try {
    for (;;) {
      opts.signal?.throwIfAborted();
      if (Date.now() >= deadline) throw new Error(`fal ${opts.modality} generation timed out`);
      await timers.setTimeout(2_500, undefined, { signal: opts.signal });
      const statusRes = await falGet(statusUrl, opts.apiKey, opts.signal);
      if (!statusRes.ok) {
        if (statusRes.status >= 500 || statusRes.status === 429) continue;
        throw new Error(`fal status poll HTTP ${statusRes.status}`);
      }
      const statusJson = (await statusRes.json()) as { status?: string; error?: unknown };
      if (statusJson.status === 'COMPLETED') {
        generationError = statusJson.error;
        break;
      }
      if (!['IN_QUEUE', 'IN_PROGRESS'].includes(String(statusJson.status))) {
        throw new Error(`fal returned unexpected status: ${statusJson.status}`);
      }
    }
  } catch (error) {
    if (opts.signal?.reason instanceof UserJobCancellation) {
      await cancelFalRequest(submitted, statusUrl, opts.apiKey);
    }
    throw error;
  }

  if (generationError) {
    await opts.onFailed?.();
    throw knownFailure(new Error(`fal generation failed: ${JSON.stringify(generationError)}`), 'upstream_task_failed');
  }
  await opts.onCompleted?.();
  // Once completion is known, stopping the download cannot cancel generation.
  opts.signal?.throwIfAborted();
  const res = await falGet(responseUrl, opts.apiKey, opts.signal);
  if (!res.ok) throw new Error(`fal result fetch HTTP ${res.status}`);
  const resultJson = await res.json();
  const urls = extractFalOutputs(resultJson, opts.modality);
  if (!urls.length) throw new Error('fal completed without media output');
  return { urls, requestId: requestId || 'fal' };
}

export async function generateFalVideoWithReceipts(opts: {
  providerId: string;
  apiKey: string;
  model: string;
  prompt: string;
  image?: string | Buffer;
  extraParams?: Record<string, unknown>;
  baseUrl?: string;
  signal?: AbortSignal;
  beforeDispatch?: () => Promise<void>;
  onReceipt?: (receipt: VideoReceipt) => Promise<void>;
  onDispatchRejected?: () => void;
}): Promise<{ urls: string[]; requestId: string }> {
  await opts.beforeDispatch?.();
  const queueBase = (opts.baseUrl || DEFAULT_FAL_QUEUE_URL).trim().replace(/\/+$/, '');
  const accountHash = videoChannelHash(opts.providerId, 'fal-video', queueBase, opts.apiKey);
  const compatible = { providerId: opts.providerId, protocol: 'fal-video' as const };
  let accepted: { requestId: string; statusUrl: string; responseUrl: string } | undefined;
  const emitReceipt = (patch: Partial<VideoReceipt> & Pick<VideoReceipt, 'taskId' | 'status'>) =>
    opts.onReceipt?.({ modelId: opts.model, estimatedCostUsd: 0, compatible, accountHash, ...patch });
  return generateFalMedia({
    apiKey: opts.apiKey,
    model: opts.model,
    modality: 'video',
    prompt: opts.prompt,
    image: opts.image,
    extraParams: opts.extraParams,
    baseUrl: opts.baseUrl,
    signal: opts.signal,
    beforeSubmit: async () => {
      await emitReceipt({ taskId: '', status: 'pending', waitTimedOut: 'needs_reconciliation' });
    },
    onSubmissionRejected: async () => {
      await emitReceipt({ taskId: '', status: 'failed', waitTimedOut: undefined });
      opts.onDispatchRejected?.();
    },
    onAccepted: async (receipt) => {
      accepted = receipt;
      await emitReceipt({
        taskId: receipt.requestId,
        status: 'pending',
        waitTimedOut: undefined,
        falUrls: { statusUrl: receipt.statusUrl, responseUrl: receipt.responseUrl },
      });
    },
    onCompleted: async () => {
      if (accepted) {
        await emitReceipt({
          taskId: accepted.requestId,
          status: 'succeeded',
          waitTimedOut: undefined,
          falUrls: { statusUrl: accepted.statusUrl, responseUrl: accepted.responseUrl },
        });
      }
    },
    onFailed: async () => {
      if (accepted) {
        await emitReceipt({
          taskId: accepted.requestId,
          status: 'failed',
          waitTimedOut: undefined,
          falUrls: { statusUrl: accepted.statusUrl, responseUrl: accepted.responseUrl },
        });
      }
    },
  });
}

// Single status/result check for a persisted Fal video order. Never submits a new job
// and never cancels a remote task if the local lookup is aborted.
export async function recoverFalVideo(
  order: VideoOrder,
  provider: ProviderConfig | undefined,
  update: VideoOrderUpdate,
  signal?: AbortSignal,
  download: (url: string, options?: { signal?: AbortSignal }) => Promise<{ buffer: Buffer }> = downloadMediaOutput,
): Promise<Buffer | Buffer[] | undefined> {
  if (!order.taskId) return undefined;
  const queueBase = (provider?.baseUrl || DEFAULT_FAL_QUEUE_URL).trim().replace(/\/+$/, '');
  const expectedOrigin = URL.parse(queueBase)?.origin;
  if (!provider?.enabled || provider.kind !== 'fal' || provider.id !== order.compatible?.providerId ||
      !provider.apiKey?.trim() || !expectedOrigin ||
      videoChannelHash(provider.id, 'fal-video', queueBase, provider.apiKey) !== order.accountHash) {
    throw new VideoRecoveryAccessError(403);
  }
  const statusUrl = trustedFalUrl(order.fal?.statusUrl, expectedOrigin);
  const responseUrl = trustedFalUrl(order.fal?.responseUrl, expectedOrigin);
  if (!statusUrl || !responseUrl) {
    throw new VideoRecoveryAccessError(403);
  }
  if (order.status !== 'succeeded') {
    signal?.throwIfAborted();
    const statusRes = await falGet(statusUrl, provider.apiKey, signal, 'error');
    if (!statusRes.ok) {
      await statusRes.body?.cancel().catch(() => {});
      if (statusRes.status >= 500 || statusRes.status === 429) return undefined;
      throw new Error(`fal status poll HTTP ${statusRes.status}`);
    }
    const statusJson = (await statusRes.json()) as { status?: string; error?: unknown };
    if (statusJson.status === 'IN_QUEUE' || statusJson.status === 'IN_PROGRESS') return undefined;
    if (statusJson.status === 'COMPLETED') {
      if (statusJson.error) {
        await update('failed', undefined, undefined, `fal generation failed: ${JSON.stringify(statusJson.error)}`);
        return undefined;
      }
      await update('succeeded');
    } else {
      throw new Error(`fal returned unexpected status: ${statusJson.status}`);
    }
  }
  signal?.throwIfAborted();
  const res = await falGet(responseUrl, provider.apiKey, signal, 'error');
  if (!res.ok) {
    await res.body?.cancel().catch(() => {});
    throw new Error(`fal result fetch HTTP ${res.status}`);
  }
  const resultJson = await res.json();
  const urls = extractFalOutputs(resultJson, 'video');
  if (!urls.length) throw new Error('fal completed without media output');
  const buffers: Buffer[] = [];
  for (const url of urls) {
    signal?.throwIfAborted();
    const downloaded = await download(url, { signal });
    buffers.push(downloaded.buffer);
  }
  return buffers.length === 1 ? buffers[0] : buffers;
}
