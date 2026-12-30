import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { test, type TestContext } from 'node:test';
import timers from 'node:timers/promises';
import { clientProject, ProjectStore } from '../server/projects/store.ts';
import { VideoPendingError, VideoRecoveryAccessError } from '../server/providers/errors.ts';
import { createWorkflowProviderAdapter, ProviderService } from '../server/providers/store.ts';
import { WorkflowExecutor } from '../server/workflows/executor.ts';
import { VALID_MP4_BUFFER } from './fixtures/media.ts';

const baseUrl = 'https://queue.fal.example.invalid';
const mediaBaseUrl = 'https://media.fal.example.invalid';
const modelId = 'fal:studio/video-v1';

interface MockQueueRecord {
  requestId: string;
  statusUrl: string;
  responseUrl: string;
  cancelUrl: string;
  status: 'IN_QUEUE' | 'IN_PROGRESS' | 'COMPLETED';
  error?: unknown;
  videoUrl: string;
}

interface MockFalQueueOptions {
  onPost?: (postNumber: number, record: MockQueueRecord) => Response | Promise<Response> | 'drop' | undefined;
  onStatus?: (record: MockQueueRecord, callCount: number) => Response | Promise<Response> | 'drop' | undefined;
  onResult?: (record: MockQueueRecord, callCount: number) => Response | Promise<Response> | 'drop' | undefined;
  onDownload?: (url: string, callCount: number) => Response | Promise<Response> | 'drop' | undefined;
}

function createMockFalQueue(t: TestContext, handlers: MockFalQueueOptions = {}) {
  const realTimeout = timers.setTimeout;
  t.mock.method(timers, 'setTimeout', (ms: number, value: unknown, options: object) =>
    realTimeout(ms === 2500 ? 0 : ms, value, options));

  const records = new Map<string, MockQueueRecord>();
  const posts: MockQueueRecord[] = [];
  const calls: string[] = [];
  const statusCounts = new Map<string, number>();
  const resultCounts = new Map<string, number>();
  const downloadCounts = new Map<string, number>();

  t.mock.method(globalThis, 'fetch', async (input: string | URL, init: RequestInit = {}) => {
    const url = String(input);
    const method = (init.method ?? 'GET').toUpperCase();
    calls.push(`${method} ${url}`);

    if (method === 'POST' && url === `${baseUrl}/studio/video-v1`) {
      const num = posts.length + 1;
      const requestId = `fal-req-${num}`;
      const taskBase = `${baseUrl}/studio/requests/${requestId}`;
      const record: MockQueueRecord = {
        requestId,
        statusUrl: `${taskBase}/status`,
        responseUrl: taskBase,
        cancelUrl: `${taskBase}/cancel`,
        status: 'COMPLETED',
        videoUrl: `${mediaBaseUrl}/clip-${num}.mp4`,
      };
      posts.push(record);
      records.set(requestId, record);

      const override = handlers.onPost?.(num, record);
      if (override === 'drop') {
        throw new TypeError('fetch failed', { cause: Object.assign(new Error('socket hang up'), { code: 'ECONNRESET' }) });
      }
      if (override) return override;
      return Response.json({
        request_id: record.requestId,
        status_url: record.statusUrl,
        response_url: record.responseUrl,
        cancel_url: record.cancelUrl,
      });
    }

    const statusMatch = /^https:\/\/queue\.fal\.example\.invalid\/studio\/requests\/([^/]+)\/status$/.exec(url);
    if (method === 'GET' && statusMatch) {
      const record = records.get(statusMatch[1]);
      if (!record) return new Response('not found', { status: 404 });
      const count = (statusCounts.get(record.requestId) ?? 0) + 1;
      statusCounts.set(record.requestId, count);
      const override = handlers.onStatus?.(record, count);
      if (override === 'drop') {
        throw new TypeError('fetch failed', { cause: Object.assign(new Error('connection reset'), { code: 'ECONNRESET' }) });
      }
      if (override) return override;
      return Response.json({ status: record.status, ...(record.error !== undefined ? { error: record.error } : {}) });
    }

    const resultMatch = /^https:\/\/queue\.fal\.example\.invalid\/studio\/requests\/([^/]+)$/.exec(url);
    if (method === 'GET' && resultMatch) {
      const record = records.get(resultMatch[1]);
      if (!record) return new Response('not found', { status: 404 });
      const count = (resultCounts.get(record.requestId) ?? 0) + 1;
      resultCounts.set(record.requestId, count);
      const override = handlers.onResult?.(record, count);
      if (override === 'drop') {
        throw new TypeError('fetch failed', { cause: Object.assign(new Error('connection reset'), { code: 'ECONNRESET' }) });
      }
      if (override) return override;
      return Response.json({ video: { url: record.videoUrl } });
    }

    if (method === 'GET' && url.startsWith(mediaBaseUrl)) {
      const count = (downloadCounts.get(url) ?? 0) + 1;
      downloadCounts.set(url, count);
      const override = handlers.onDownload?.(url, count);
      if (override === 'drop') {
        throw new TypeError('fetch failed', { cause: Object.assign(new Error('connection reset'), { code: 'ECONNRESET' }) });
      }
      if (override) return override;
      return new Response(VALID_MP4_BUFFER, {
        status: 200,
        headers: { 'content-type': 'video/mp4' },
      });
    }

    throw new Error(`Unexpected fetch: ${method} ${url}`);
  });

  return { posts, records, calls };
}

async function setupFalProject(t: TestContext, batchCount: number, apiKey = 'fal-secret-key') {
  const root = await mkdtemp(path.join(tmpdir(), 'opentv-fal-batch-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const projectsDir = path.join(root, 'projects');
  const configPath = path.join(root, 'config.json');

  const createSession = async (overrideKey = apiKey, overrideBaseUrl = baseUrl) => {
    const store = new ProjectStore(projectsDir);
    const service = new ProviderService(configPath);
    await service.upsertProvider({
      id: 'fal',
      kind: 'fal',
      name: 'Fal',
      enabled: true,
      apiKey: overrideKey,
      baseUrl: overrideBaseUrl,
    });
    t.mock.method(service, 'resolveModel', async () => ({
      provider: {
        id: 'fal',
        kind: 'fal',
        name: 'Fal',
        enabled: true,
        hasApiKey: true,
        apiKey: overrideKey,
        baseUrl: overrideBaseUrl,
      },
      model: {
        id: modelId,
        name: 'Studio Video',
        providerId: 'fal',
        providerKind: 'fal',
        modality: 'video',
      },
    }));
    const executor = new WorkflowExecutor(store, createWorkflowProviderAdapter(service));
    t.after(() => { executor.close(); });
    return { store, service, executor };
  };

  const session = await createSession();
  const { project, canvas } = await session.store.createProject({ name: `Fal Batch ${batchCount}` });
  const { node } = await session.store.addNode(project.id, canvas.id, {
    type: 'video',
    data: {
      label: 'Shot 1',
      providerId: 'fal',
      model: modelId,
      prompt: 'rainy neon alley',
      mode: 'text-to-video',
      batchCount,
    },
  });

  return {
    root,
    projectId: project.id,
    canvasId: canvas.id,
    nodeId: node.id,
    session,
    reopen: createSession,
  };
}

for (const batchCount of [1, 2, 4] as const) {
  test(`retrying an unchanged Fal batch of ${batchCount} after a lost first response never silently resubmits and requires confirmation`, async t => {
    const { projectId, canvasId, nodeId, session, reopen } = await setupFalProject(t, batchCount);
    const queue = createMockFalQueue(t, {
      onPost: (postNum) => (postNum === 1 ? 'drop' : undefined),
    });

    // First attempt drops after the Fal queue receives request #1.
    await assert.rejects(session.executor.runNode(projectId, canvasId, nodeId), /fetch failed/);
    assert.equal(queue.posts.length, 1);

    // State persists across reopening and private fields are hidden from clients.
    const reopened = await reopen();
    const persisted = await reopened.store.getProject(projectId);
    assert.equal(persisted.videoOrders?.length, 1);
    const uncertainOrder = persisted.videoOrders![0];
    assert.equal(uncertainOrder.status, 'pending');
    assert.equal(uncertainOrder.taskId, '');
    assert.equal(uncertainOrder.waitTimedOut, 'needs_reconciliation');
    assert.deepEqual(uncertainOrder.fal, { batchId: uncertainOrder.fal!.batchId, index: 0, total: batchCount });

    const sanitized = JSON.stringify(clientProject(persisted));
    assert.equal(sanitized.includes('accountHash'), false);
    assert.equal(sanitized.includes('statusUrl'), false);
    assert.equal(sanitized.includes('responseUrl'), false);

    // Retrying the unchanged batch without confirmation never submits another generation.
    for (let attempt = 0; attempt < 2; attempt++) {
      await assert.rejects(
        reopened.executor.runNode(projectId, canvasId, nodeId),
        (err: unknown) =>
          err instanceof VideoPendingError &&
          err.timedOut === 'needs_reconciliation' &&
          err.inputsChanged === true &&
          err.orderId === uncertainOrder.id,
      );
    }
    assert.equal(queue.posts.length, 1, 'retrying without confirmation must keep total submissions at 1');

    // Guarded runs cannot silently replace an uncertain submission even if an order ID is passed.
    await assert.rejects(
      reopened.executor.runNode(projectId, canvasId, nodeId, {
        guarded: true,
        confirmedVideoOrderId: uncertainOrder.id,
      }),
      VideoPendingError,
    );
    assert.equal(queue.posts.length, 1);

    // Explicit confirmation supersedes the uncertain order and completes the full batch.
    const confirmed = await reopened.executor.runNode(projectId, canvasId, nodeId, {
      confirmedVideoOrderId: uncertainOrder.id,
    });
    assert.equal(confirmed.job.status, 'completed');
    assert.equal(confirmed.node.data.outputAssets?.length, batchCount);
    assert.equal(confirmed.node.data.takeHistory?.length, batchCount);
    assert.equal(queue.posts.length, 1 + batchCount);

    const afterConfirm = await (await reopen()).store.getProject(projectId);
    assert.equal(afterConfirm.videoOrders?.find(o => o.id === uncertainOrder.id)?.supersededBy, confirmed.job.id);
    assert.equal(afterConfirm.videoOrders?.filter(o => o.status === 'saved').length, batchCount);

    // Replaying the same confirmation is rejected without submitting again.
    await assert.rejects(
      reopened.executor.runNode(projectId, canvasId, nodeId, { confirmedVideoOrderId: uncertainOrder.id }),
      /Video order changed/,
    );
    assert.equal(queue.posts.length, 1 + batchCount);
  });
}

for (const batchCount of [2, 4] as const) {
  test(`mid-batch lost response (${batchCount} videos) preserves completed takes, blocks silent retry, and generates only missing videos on confirmation`, async t => {
    const { projectId, canvasId, nodeId, session, reopen } = await setupFalProject(t, batchCount);
    const queue = createMockFalQueue(t, {
      // Video 0 succeeds; video 1 response drops after queue receives POST #2.
      onPost: (postNum) => (postNum === 2 ? 'drop' : undefined),
    });

    await assert.rejects(session.executor.runNode(projectId, canvasId, nodeId), /fetch failed/);
    assert.equal(queue.posts.length, 2);

    // Reopen and verify completed take 0 is still available on the node.
    const reopened = await reopen();
    const reopenedCanvas = await reopened.store.getCanvas(projectId, canvasId);
    const reopenedNode = reopenedCanvas.nodes.find(n => n.id === nodeId)!;
    assert.equal(reopenedNode.data.takeHistory?.length, 1);
    assert.equal(reopenedNode.data.outputAssets?.length, 1);
    const firstAssetId = reopenedNode.data.outputAssets![0].id;

    const persisted = await reopened.store.getProject(projectId);
    const savedOrders = persisted.videoOrders!.filter(o => o.status === 'saved');
    const pendingOrders = persisted.videoOrders!.filter(o => o.status === 'pending');
    assert.equal(savedOrders.length, 1);
    assert.equal(savedOrders[0].fal?.index, 0);
    assert.equal(pendingOrders.length, 1);
    assert.equal(pendingOrders[0].fal?.index, 1);
    assert.equal(pendingOrders[0].taskId, '');
    assert.equal(pendingOrders[0].waitTimedOut, 'needs_reconciliation');

    // Retrying without confirmation blocks and leaves completed take 0 intact.
    await assert.rejects(
      reopened.executor.runNode(projectId, canvasId, nodeId),
      (err: unknown) => err instanceof VideoPendingError && err.orderId === pendingOrders[0].id,
    );
    assert.equal(queue.posts.length, 2);
    const afterBlockedCanvas = await reopened.store.getCanvas(projectId, canvasId);
    assert.equal(afterBlockedCanvas.nodes.find(n => n.id === nodeId)?.data.outputAssets?.[0].id, firstAssetId);

    // Confirmed replacement skips already-completed video 0 and generates only items 1..N-1.
    const completed = await reopened.executor.runNode(projectId, canvasId, nodeId, {
      confirmedVideoOrderId: pendingOrders[0].id,
    });
    assert.equal(completed.job.status, 'completed');
    assert.equal(completed.node.data.outputAssets?.length, batchCount);
    assert.equal(completed.node.data.outputAssets?.[0].id, firstAssetId, 'completed take 0 must be preserved');
    assert.equal(completed.node.data.takeHistory?.length, batchCount);
    // Total POSTs: 1 (completed v0) + 1 (dropped v1) + (batchCount - 1) (confirmed v1 + remaining missing videos).
    assert.equal(queue.posts.length, 2 + (batchCount - 1));
  });
}

for (const batchCount of [2, 4] as const) {
  test(`retrying an unchanged Fal batch of ${batchCount} recovers an accepted submission and generates only genuinely missing videos`, async t => {
    const { projectId, canvasId, nodeId, session, reopen } = await setupFalProject(t, batchCount);
    let dropFirstStatus = true;
    const queue = createMockFalQueue(t, {
      onStatus: (record) => {
        if (record.requestId === 'fal-req-1' && dropFirstStatus) {
          dropFirstStatus = false;
          return 'drop';
        }
        return undefined;
      },
    });

    // POST #1 succeeds with request_id fal-req-1, then polling fails.
    await assert.rejects(session.executor.runNode(projectId, canvasId, nodeId), /fetch failed/);
    assert.equal(queue.posts.length, 1);

    // Reopen while fal-req-1 is still IN_PROGRESS: retry checks status and submits nothing.
    const reopened = await reopen();
    queue.records.get('fal-req-1')!.status = 'IN_PROGRESS';
    await assert.rejects(
      reopened.executor.runNode(projectId, canvasId, nodeId),
      (err: unknown) => err instanceof VideoPendingError && err.taskId === 'fal-req-1',
    );
    assert.equal(queue.posts.length, 1);

    // Once fal-req-1 completes, retry recovers it without resubmitting and generates missing items 1..N-1.
    queue.records.get('fal-req-1')!.status = 'COMPLETED';
    const finished = await reopened.executor.runNode(projectId, canvasId, nodeId);
    assert.equal(finished.job.status, 'completed');
    assert.equal(finished.node.data.outputAssets?.length, batchCount);
    assert.equal(finished.node.data.takeHistory?.length, batchCount);
    assert.equal(queue.posts.length, batchCount, 'recovered item 0 must never be resubmitted');

    // A subsequent run on the now-completed batch starts a normal fresh batch.
    const freshRun = await reopened.executor.runNode(projectId, canvasId, nodeId);
    assert.equal(freshRun.job.status, 'completed');
    assert.equal(queue.posts.length, batchCount * 2);
  });
}

test('direct recoverVideoOrder recovers item 0 without starting new POSTs, and subsequent retry generates only missing item 1', async t => {
  const { projectId, canvasId, nodeId, session, reopen } = await setupFalProject(t, 2);
  let dropDownloadOnce = true;
  const queue = createMockFalQueue(t, {
    onDownload: (url) => {
      if (url.endsWith('/clip-1.mp4') && dropDownloadOnce) {
        dropDownloadOnce = false;
        return 'drop';
      }
      return undefined;
    },
  });

  // POST #1 succeeds and completes on Fal, then video download drops after status=succeeded is persisted.
  await assert.rejects(session.executor.runNode(projectId, canvasId, nodeId), /fetch failed/);
  assert.equal(queue.posts.length, 1);

  const reopened = await reopen();
  const order0 = (await reopened.store.getProject(projectId)).videoOrders![0];
  assert.equal(order0.status, 'succeeded');
  assert.equal(order0.taskId, 'fal-req-1');

  const statusCallsBefore = queue.calls.filter(c => c.endsWith('/status')).length;
  const recovered = await reopened.executor.recoverVideoOrder(projectId, order0.id);
  assert.equal(recovered.status, 'saved');
  assert.equal(queue.posts.length, 1, 'direct recovery must not submit new items');
  assert.equal(queue.calls.filter(c => c.endsWith('/status')).length, statusCallsBefore, 'succeeded order skips redundant status poll');

  // Retrying the unchanged 2-video batch now generates only missing item 1 and keeps take 0.
  const finished = await reopened.executor.runNode(projectId, canvasId, nodeId);
  assert.equal(finished.job.status, 'completed');
  assert.equal(finished.node.data.outputAssets?.length, 2);
  assert.equal(queue.posts.length, 2);
});

test('explicit HTTP 400 refusal does not block retry and does not supersede a prior uncertain order', async t => {
  const { projectId, canvasId, nodeId, session, reopen } = await setupFalProject(t, 2);
  const queue = createMockFalQueue(t, {
    onPost: (postNum) => {
      if (postNum === 1) return 'drop';
      if (postNum === 2) return new Response('invalid input', { status: 400 });
      return undefined;
    },
  });

  // Attempt 1: uncertain submission.
  await assert.rejects(session.executor.runNode(projectId, canvasId, nodeId), /fetch failed/);
  const reopened = await reopen();
  const uncertain = (await reopened.store.getProject(projectId)).videoOrders![0];

  // Confirmed replacement gets an explicit HTTP 400 rejection: original uncertain order stays un-superseded!
  await assert.rejects(
    reopened.executor.runNode(projectId, canvasId, nodeId, { confirmedVideoOrderId: uncertain.id }),
    /fal submit HTTP 400/,
  );
  assert.equal(queue.posts.length, 2);

  // Retrying without confirmation is STILL blocked by the original uncertain order.
  await assert.rejects(
    reopened.executor.runNode(projectId, canvasId, nodeId),
    (err: unknown) => err instanceof VideoPendingError && err.orderId === uncertain.id,
  );
  assert.equal(queue.posts.length, 2);

  // Re-confirming the original uncertain order succeeds and completes both videos.
  const done = await reopened.executor.runNode(projectId, canvasId, nodeId, { confirmedVideoOrderId: uncertain.id });
  assert.equal(done.job.status, 'completed');
  assert.equal(done.node.data.outputAssets?.length, 2);
  assert.equal(queue.posts.length, 4);
});

test('Fal recovery enforces channel ownership and rejects changed credentials without sending them to the old order URL', async t => {
  const { projectId, canvasId, nodeId, session, reopen } = await setupFalProject(t, 2, 'key-one');
  let dropPoll = true;
  const queue = createMockFalQueue(t, {
    onStatus: () => (dropPoll ? (dropPoll = false, 'drop') : undefined),
  });

  await assert.rejects(session.executor.runNode(projectId, canvasId, nodeId), /fetch failed/);
  const order0 = (await session.store.getProject(projectId)).videoOrders![0];
  assert.equal(order0.taskId, 'fal-req-1');

  const callsBefore = queue.calls.length;
  const wrongKeySession = await reopen('key-two');
  await assert.rejects(
    wrongKeySession.executor.recoverVideoOrder(projectId, order0.id),
    VideoRecoveryAccessError,
  );
  assert.equal(queue.calls.length, callsBefore, 'mismatched credentials must never contact Fal');
});
