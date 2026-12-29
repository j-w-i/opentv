import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { test, type TestContext } from 'node:test';
import { promisify } from 'node:util';
import type { AssetRef, CanvasDocument, CanvasNode, ScriptShot } from '../shared/types.ts';
import { canvasSources } from '../shared/stitch-sources.ts';
import { exportProjectZip, importCanvasFromZip } from '../server/projects/archive.ts';
import {
  DEFAULT_PRISM_OPENTV_RESOURCE_ID,
  OPENTV_PRISM_PAGE_ID,
} from '../shared/prism-templates.ts';
import { remapScriptShots } from '../server/projects/clone-connections.ts';
import { PrismTemplateCatalog } from '../server/projects/prism-templates.ts';
import { TemplateStore } from '../server/projects/templates.ts';
import { createServer } from './fixtures/server.ts';
import { makeValidPng, makeValidWav } from './fixtures/media.ts';

const exec = promisify(execFile);

function makeToneWav(hz: number, durationSec: number): Buffer {
  const wav = makeValidWav(durationSec);
  for (let i = 0; i < (wav.length - 44) / 2; i++) {
    wav.writeInt16LE(Math.round(4096 * Math.sin((i * hz * Math.PI) / 4000)), 44 + 2 * i);
  }
  return wav;
}

function toneAudible(pcm: Buffer, startSec: number, hz: number): boolean {
  const sampleOffset = Math.round(startSec * 8000);
  if ((sampleOffset + 800) * 2 > pcm.length) return false;
  let real = 0;
  let imaginary = 0;
  for (let i = 0; i < 800; i++) {
    const sample = pcm.readInt16LE((sampleOffset + i) * 2);
    real += sample * Math.cos((i * hz * Math.PI) / 4000);
    imaginary += sample * Math.sin((i * hz * Math.PI) / 4000);
  }
  return Math.hypot(real, imaginary) / 400 > 100;
}

async function inspectRenderedMp4(filePath: string) {
  const { stdout: srt } = await exec('ffmpeg', ['-v', 'error', '-i', filePath, '-map', '0:s:0', '-f', 'srt', '-']);
  const { stdout: pcm } = await exec(
    'ffmpeg',
    ['-v', 'error', '-i', filePath, '-vn', '-ar', '8000', '-ac', '1', '-f', 's16le', '-'],
    { encoding: 'buffer' },
  );
  return { srt, pcm };
}

async function setupBundleFixture(t: TestContext) {
  const root = await mkdtemp(path.join(os.tmpdir(), 'zip-import-shots-'));
  const server = await createServer({
    projectsDir: path.join(root, 'projects'),
    configPath: path.join(root, 'config.json'),
    templatesPath: path.join(root, 'templates.json'),
    enableWatcher: false,
  });
  t.after(async () => {
    await server.close();
    await rm(root, { recursive: true, force: true });
  });

  const clipFile = path.join(root, 'clip.mp4');
  await exec('ffmpeg', [
    '-f', 'lavfi', '-i', 'color=c=blue:s=160x90:d=1:r=24',
    '-c:v', 'libx264', '-pix_fmt', 'yuv420p', clipFile,
  ]);
  const clipBytes = await readFile(clipFile);
  const pngBytes = makeValidPng(160, 90);

  async function seedAsset(
    projectId: string,
    rootDir: string,
    relativePath: string,
    bytes: Buffer,
    meta: { kind: AssetRef['kind']; name: string; durationSec?: number; role?: AssetRef['role'] },
  ): Promise<AssetRef> {
    await writeFile(path.join(rootDir, relativePath), bytes);
    return server.store.registerExistingAsset(projectId, relativePath, {
      kind: meta.kind,
      category: meta.kind === 'audio' ? 'audio' : meta.kind === 'video' ? 'video' : 'image',
      name: meta.name,
      durationSec: meta.durationSec,
      role: meta.role,
      source: 'uploaded',
    });
  }

  async function serveBundleTemplate(zipBuffer: Buffer, templateId: string) {
    const sha256 = createHash('sha256').update(zipBuffer).digest('hex');
    const httpServer = http.createServer((req, res) => {
      const origin = `http://127.0.0.1:${(httpServer.address() as AddressInfo).port}`;
      if (req.url === '/manifest.json') {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({
          manifestVersion: '2',
          resourceId: DEFAULT_PRISM_OPENTV_RESOURCE_ID,
          environment: 'prod',
          channel: 'default',
          publicationId: `pub-${templateId}`,
          version: '1.0.0',
          defaultLocale: 'en-US',
          mainUrl: '/main.json',
        }));
        return;
      }
      if (req.url === '/main.json') {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({
          mainVersion: '2',
          resourceId: DEFAULT_PRISM_OPENTV_RESOURCE_ID,
          environment: 'prod',
          channel: 'default',
          publicationId: `pub-${templateId}`,
          version: '1.0.0',
          defaultLocale: 'en-US',
          content: {
            'en-US': {
              pageId: OPENTV_PRISM_PAGE_ID,
              templates: [
                {
                  id: templateId,
                  isVisible: true,
                  name: 'Bundle Template',
                  summary: 'Bundle-backed template',
                  category: 'short-drama',
                  kind: 'short-drama',
                  aspectRatio: '16:9',
                  nodeCount: 4,
                  canvasCount: 1,
                  bundleUrl: `${origin}/objects/${sha256}.zip`,
                  bundleSha256: sha256,
                  bundleBytes: zipBuffer.length,
                },
              ],
            },
          },
        }));
        return;
      }
      if (req.url === `/objects/${sha256}.zip`) {
        res.writeHead(200, { 'content-type': 'application/zip' });
        res.end(zipBuffer);
        return;
      }
      res.writeHead(404).end();
    });
    await new Promise<void>(resolve => httpServer.listen(0, '127.0.0.1', () => resolve()));
    t.after(async () => {
      httpServer.closeAllConnections();
      await new Promise<void>(resolve => httpServer.close(() => resolve()));
    });
    const baseUrl = `http://127.0.0.1:${(httpServer.address() as AddressInfo).port}`;
    const catalog = new PrismTemplateCatalog({
      cacheDir: path.join(root, `cache-${templateId}`),
      env: 'prod',
      channelBaseUrlOverride: baseUrl,
      extraAllowedOrigins: [baseUrl],
    });
    return new TemplateStore(path.join(root, `templates-${templateId}.json`), catalog);
  }

  async function stitchCanvas(projectId: string, canvas: CanvasDocument, body: Record<string, unknown>) {
    const res = await server.app.request(`/api/projects/${projectId}/canvases/${canvas.id}/stitch?wait=1`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ generateSrt: true, resolution: '720p', ...body }),
    });
    const json = await res.json() as { asset: AssetRef };
    assert.equal(res.status, 200, JSON.stringify(json));
    const project = await server.store.getProject(projectId);
    return path.join(project.rootDir, json.asset.relativePath);
  }

  return { server, clipBytes, pngBytes, seedAsset, serveBundleTemplate, stitchCanvas };
}

for (const route of ['shared-zip', 'bundle-template'] as const) {
  test(`#940 (${route}): remaps image/video/audio shot refs, preserves detached shots, and exports two-shot captions and voice in order`, async t => {
    const { server, clipBytes, pngBytes, seedAsset, serveBundleTemplate, stitchCanvas } = await setupBundleFixture(t);
    const { project: srcProject, canvas: srcCanvas } = await server.store.createProject({ name: 'Source Bundle' });

    const img1 = await seedAsset(srcProject.id, srcProject.rootDir, 'assets/images/p1.png', pngBytes, { kind: 'image', name: 'p1.png' });
    const img2 = await seedAsset(srcProject.id, srcProject.rootDir, 'assets/images/p2.png', pngBytes, { kind: 'image', name: 'p2.png' });
    const vid1 = await seedAsset(srcProject.id, srcProject.rootDir, 'assets/videos/v1.mp4', clipBytes, { kind: 'video', name: 'v1.mp4', durationSec: 1 });
    const vid2 = await seedAsset(srcProject.id, srcProject.rootDir, 'assets/videos/v2.mp4', clipBytes, { kind: 'video', name: 'v2.mp4', durationSec: 1 });
    const voice2 = await seedAsset(srcProject.id, srcProject.rootDir, 'assets/audio/voice2.wav', makeToneWav(600, 0.4), {
      kind: 'audio', name: 'voice2.wav', durationSec: 0.4, role: 'voiceover',
    });
    const detachedVoice = await seedAsset(srcProject.id, srcProject.rootDir, 'assets/audio/detached.wav', makeToneWav(400, 0.4), {
      kind: 'audio', name: 'detached.wav', durationSec: 0.4, role: 'voiceover',
    });

    const shots: ScriptShot[] = [
      { id: 'shot-1', index: 1, title: 'Shot 1', scene: 'Intro', visualPrompt: 'Intro', durationSec: 1, dialogue: 'First silent cut', imageNodeId: 'orig-img-1', videoNodeId: 'orig-vid-1' },
      { id: 'shot-2', index: 2, title: 'Shot 2', scene: 'Reply', visualPrompt: 'Reply', durationSec: 1, dialogue: 'Second voiced cut', imageNodeId: 'orig-img-2', videoNodeId: 'orig-vid-2', audioNodeId: 'orig-aud-2' },
      { id: 'shot-detached', index: 3, title: 'Detached', scene: 'Cut', visualPrompt: 'Cut', durationSec: 1, dialogue: 'Detached caption', visualBindingDetached: true, audioNodeId: 'orig-aud-detached' },
    ];
    const nodes: CanvasNode[] = [
      { id: 'orig-script', type: 'script', position: { x: 0, y: 0 }, data: { label: 'Script', nodeType: 'script', status: 'completed', scriptShots: shots } },
      { id: 'orig-img-1', type: 'image', position: { x: 200, y: 0 }, data: { label: 'Panel 1', nodeType: 'image', status: 'completed', outputAssets: [img1] } },
      { id: 'orig-img-2', type: 'image', position: { x: 200, y: 150 }, data: { label: 'Panel 2', nodeType: 'image', status: 'completed', outputAssets: [img2] } },
      { id: 'orig-vid-1', type: 'video', position: { x: 400, y: 0 }, data: { label: 'Video 1', nodeType: 'video', status: 'completed', outputAssets: [vid1] } },
      { id: 'orig-vid-2', type: 'video', position: { x: 400, y: 150 }, data: { label: 'Video 2', nodeType: 'video', status: 'completed', outputAssets: [vid2] } },
      { id: 'orig-aud-2', type: 'audio', position: { x: 400, y: 300 }, data: { label: 'Voice 2', nodeType: 'audio', status: 'completed', audioTrackKind: 'voiceover', outputAssets: [voice2] } },
      { id: 'orig-aud-detached', type: 'audio', position: { x: 400, y: 450 }, data: { label: 'Detached Voice', nodeType: 'audio', status: 'completed', audioTrackKind: 'voiceover', outputAssets: [detachedVoice] } },
    ];
    await server.store.updateCanvas(srcProject.id, srcCanvas.id, { nodes, edges: [] });

    const { buffer: zipBuffer } = await exportProjectZip(server.store, srcProject.id);
    const originalZipCopy = Buffer.from(zipBuffer);

    const { project: dstProject } = await server.store.createProject({ name: 'Target Project' });
    let imported: CanvasDocument;
    if (route === 'shared-zip') {
      imported = await importCanvasFromZip(server.store, dstProject.id, zipBuffer);
    } else {
      const templateStore = await serveBundleTemplate(zipBuffer, `tpl-two-shot-${route}`);
      imported = (await templateStore.instantiateCanvas(server.store, dstProject.id, `tpl-two-shot-${route}`)).canvas;
    }

    // Source bundle stays unchanged.
    assert.ok(zipBuffer.equals(originalZipCopy));

    const byLabel = new Map(imported.nodes.map(n => [n.data.label, n]));
    const importedScript = byLabel.get('Script')!;
    const importedShots = importedScript.data.scriptShots!;
    assert.equal(importedShots.length, 3);

    // Every imported shot points to the newly imported media node IDs, never the source IDs.
    assert.notEqual(byLabel.get('Panel 1')!.id, 'orig-img-1');
    assert.equal(importedShots[0].imageNodeId, byLabel.get('Panel 1')!.id);
    assert.equal(importedShots[0].videoNodeId, byLabel.get('Video 1')!.id);
    assert.equal(importedShots[0].audioNodeId, undefined);

    assert.equal(importedShots[1].imageNodeId, byLabel.get('Panel 2')!.id);
    assert.equal(importedShots[1].videoNodeId, byLabel.get('Video 2')!.id);
    assert.equal(importedShots[1].audioNodeId, byLabel.get('Voice 2')!.id);

    assert.equal(importedShots[2].visualBindingDetached, true);
    assert.equal(importedShots[2].imageNodeId, undefined);
    assert.equal(importedShots[2].videoNodeId, undefined);
    assert.equal(importedShots[2].audioNodeId, byLabel.get('Detached Voice')!.id);

    // Rendered two-shot export keeps both captions in order, silence on cut 1, and voice 2 on cut 2.
    const plan = canvasSources(imported.nodes, true, imported.edges);
    const mp4 = await stitchCanvas(dstProject.id, imported, {
      clipPaths: plan.sources.map(a => a.relativePath),
      audioPaths: plan.audioAssets.map(a => a.relativePath),
    });
    const { srt, pcm } = await inspectRenderedMp4(mp4);
    assert.match(srt, /00:00:00,000 --> .*\r?\nFirst silent cut[\s\S]*00:00:01,000 --> .*\r?\nSecond voiced cut/);
    assert.doesNotMatch(srt, /Detached caption/);
    assert.equal(toneAudible(pcm, 0.1, 400), false, 'detached 400Hz tone must not play on cut 1');
    assert.equal(toneAudible(pcm, 0.1, 600), false, 'cut 1 must be silent');
    assert.equal(toneAudible(pcm, 1.1, 600), true, 'cut 2 must play 600Hz voice');
    assert.equal(toneAudible(pcm, 1.1, 400), false, 'detached 400Hz tone must not play on cut 2');
  });

  for (const exportMode of ['storyboard', 'editor-1clip', 'editor-2clip', 'editor-script-edge'] as const) {
    test(`#940 (${route} / ${exportMode}): detached shot A with 1.1s narration never plays over or delays shot B's caption and voice`, async t => {
      const { server, clipBytes, seedAsset, serveBundleTemplate, stitchCanvas } = await setupBundleFixture(t);
      const { project: srcProject, canvas: srcCanvas } = await server.store.createProject({ name: 'Detached A Source' });

      const vidB = await seedAsset(srcProject.id, srcProject.rootDir, 'assets/videos/vidB.mp4', clipBytes, { kind: 'video', name: 'vidB.mp4', durationSec: 1 });
      const vidExtra = await seedAsset(srcProject.id, srcProject.rootDir, 'assets/videos/vidExtra.mp4', clipBytes, { kind: 'video', name: 'vidExtra.mp4', durationSec: 1 });
      // Shot A has a 1.1s narration (400Hz); Shot B has a 0.4s narration (600Hz).
      const voiceA = await seedAsset(srcProject.id, srcProject.rootDir, 'assets/audio/voiceA.wav', makeToneWav(400, 1.1), {
        kind: 'audio', name: 'voiceA.wav', durationSec: 1.1, role: 'voiceover',
      });
      const voiceB = await seedAsset(srcProject.id, srcProject.rootDir, 'assets/audio/voiceB.wav', makeToneWav(600, 0.4), {
        kind: 'audio', name: 'voiceB.wav', durationSec: 0.4, role: 'voiceover',
      });

      const shots: ScriptShot[] = [
        { id: 'shot-a', index: 1, title: 'Shot A', scene: 'Detached A', visualPrompt: 'A', durationSec: 1, dialogue: 'Caption A', visualBindingDetached: true, audioNodeId: 'orig-voice-a' },
        { id: 'shot-b', index: 2, title: 'Shot B', scene: 'Bound B', visualPrompt: 'B', durationSec: 1, dialogue: 'Caption B', videoNodeId: 'orig-vid-b', audioNodeId: 'orig-voice-b' },
      ];
      const nodes: CanvasNode[] = [
        { id: 'orig-script', type: 'script', position: { x: 0, y: 0 }, data: { label: 'Script', nodeType: 'script', status: 'completed', scriptShots: shots } },
        { id: 'orig-vid-b', type: 'video', position: { x: 200, y: 0 }, data: { label: 'Video B', nodeType: 'video', status: 'completed', outputAssets: [vidB] } },
        { id: 'orig-voice-a', type: 'audio', position: { x: 200, y: 150 }, data: { label: 'Voice A', nodeType: 'audio', status: 'completed', audioTrackKind: 'voiceover', outputAssets: [voiceA] } },
        { id: 'orig-voice-b', type: 'audio', position: { x: 200, y: 300 }, data: { label: 'Voice B', nodeType: 'audio', status: 'completed', audioTrackKind: 'voiceover', outputAssets: [voiceB] } },
      ];
      const edges: CanvasDocument['edges'] = [];
      if (exportMode !== 'storyboard') {
        if (exportMode === 'editor-2clip') {
          nodes.push({ id: 'orig-vid-extra', type: 'video', position: { x: 200, y: 450 }, data: { label: 'Video Extra', nodeType: 'video', status: 'completed', outputAssets: [vidExtra] } });
        }
        nodes.push({ id: 'orig-editor', type: 'editor', position: { x: 500, y: 0 }, data: { label: 'Editor', nodeType: 'editor', status: 'idle', width: 160, height: 90, aspectRatio: '16:9' } });
        edges.push(
          ...(exportMode === 'editor-script-edge' ? [{ id: 'e-script', source: 'orig-script', target: 'orig-editor' }] : []),
          { id: 'e-vb', source: 'orig-vid-b', target: 'orig-editor' },
          ...(exportMode === 'editor-2clip' ? [{ id: 'e-vx', source: 'orig-vid-extra', target: 'orig-editor' }] : []),
          { id: 'e-va', source: 'orig-voice-a', target: 'orig-editor' },
          { id: 'e-vb-aud', source: 'orig-voice-b', target: 'orig-editor' },
        );
      }
      await server.store.updateCanvas(srcProject.id, srcCanvas.id, { nodes, edges });

      const { buffer: zipBuffer } = await exportProjectZip(server.store, srcProject.id);
      const { project: dstProject } = await server.store.createProject({ name: `Dst ${route} ${exportMode}` });
      let imported: CanvasDocument;
      if (route === 'shared-zip') {
        imported = await importCanvasFromZip(server.store, dstProject.id, zipBuffer);
      } else {
        const templateStore = await serveBundleTemplate(zipBuffer, `tpl-detached-${route}-${exportMode}`);
        imported = (await templateStore.instantiateCanvas(server.store, dstProject.id, `tpl-detached-${route}-${exportMode}`)).canvas;
      }

      const byLabel = new Map(imported.nodes.map(n => [n.data.label, n]));
      // Shot A's audio node remains available on the imported canvas.
      const importedVoiceA = byLabel.get('Voice A')!;
      assert.equal(importedVoiceA.data.outputAssets?.length, 1);

      const body = exportMode === 'storyboard'
        ? { clipPaths: [byLabel.get('Video B')!.data.outputAssets![0].relativePath] }
        : { nodeId: byLabel.get('Editor')!.id };
      const mp4 = await stitchCanvas(dstProject.id, imported, body);
      const { srt, pcm } = await inspectRenderedMp4(mp4);

      assert.match(srt, /00:00:00,000 --> .*\r?\nCaption B/);
      assert.doesNotMatch(srt, /Caption A/);
      assert.equal(toneAudible(pcm, 0.1, 600), true, 'B voice (600Hz) must play during B clip at 0.1s');
      assert.equal(toneAudible(pcm, 0.1, 400), false, 'detached A voice (400Hz) must NOT play over B');
      if (exportMode === 'editor-2clip') {
        assert.equal(toneAudible(pcm, 1.1, 600), false, 'B voice must not be delayed to 1.1s after B caption ends');
      }
    });
  }
}

test('#940: remapScriptShots detaches missing visual bindings while remapping present audio nodes', () => {
  const nodes: CanvasNode[] = [
    {
      id: 'new-script',
      type: 'script',
      position: { x: 0, y: 0 },
      data: {
        label: 'Script',
        nodeType: 'script',
        status: 'completed',
        scriptShots: [
          { id: 's1', index: 1, title: 'S1', scene: '', visualPrompt: '', durationSec: 1, imageNodeId: 'missing-img', videoNodeId: 'missing-vid', audioNodeId: 'old-aud' },
          { id: 's2', index: 2, title: 'S2', scene: '', visualPrompt: '', durationSec: 1, visualBindingDetached: true, audioNodeId: 'missing-aud' },
        ],
      },
    },
  ];
  remapScriptShots(nodes, new Map([['old-aud', 'new-aud']]));
  const [s1, s2] = nodes[0].data.scriptShots!;
  assert.equal(s1.imageNodeId, undefined);
  assert.equal(s1.videoNodeId, undefined);
  assert.equal(s1.visualBindingDetached, true);
  assert.equal(s1.audioNodeId, 'new-aud');
  assert.equal(s2.visualBindingDetached, true);
  assert.equal(s2.audioNodeId, undefined);
});
