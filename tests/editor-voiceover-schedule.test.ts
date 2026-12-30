import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { test, type TestContext } from 'node:test';
import { promisify } from 'node:util';
import type { AssetRef, CanvasDocument, CanvasNode } from '../shared/types.ts';
import { exportProjectZip, importCanvasFromZip } from '../server/projects/archive.ts';
import { alignSequentialAudioTracks, ffmpegMedia } from '../server/media/ffmpeg.ts';
import { orderIndexedVoiceovers } from '../server/workflows/editor-shots.ts';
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

async function setupRenderFixture(t: TestContext) {
  const root = await mkdtemp(path.join(os.tmpdir(), 'editor-voice-sched-'));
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

  async function stitchCanvas(projectId: string, canvas: CanvasDocument, body: Record<string, unknown> = {}) {
    const res = await server.app.request(`/api/projects/${projectId}/canvases/${canvas.id}/stitch?wait=1`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ resolution: '720p', ...body }),
    });
    const payload = (await res.json()) as { asset?: AssetRef; error?: string };
    assert.equal(res.status, 200, JSON.stringify(payload));
    assert.ok(payload.asset, 'stitch response must include rendered asset');
    const project = await server.store.getProject(projectId);
    assert.ok(project);
    return path.join(project.rootDir, payload.asset.relativePath);
  }

  return { server, root, clipBytes, seedAsset, stitchCanvas };
}

for (const mode of ['direct', 'inferred', 'zip'] as const) {
  test(`#940 regression (${mode}): packed standalone narration on 3x1s clips (0.7s/1.2s/0.9s) finishes before the next line begins with zero overlap`, async t => {
    const { server, clipBytes, seedAsset, stitchCanvas } = await setupRenderFixture(t);
    const { project: srcProject, canvas: srcCanvas } = await server.store.createProject({ name: `Packed No Overlap ${mode}` });

    const vidA = await seedAsset(srcProject.id, srcProject.rootDir, 'assets/videos/va.mp4', clipBytes, { kind: 'video', name: 'va.mp4', durationSec: 1 });
    const vidB = await seedAsset(srcProject.id, srcProject.rootDir, 'assets/videos/vb.mp4', clipBytes, { kind: 'video', name: 'vb.mp4', durationSec: 1 });
    const vidC = await seedAsset(srcProject.id, srcProject.rootDir, 'assets/videos/vc.mp4', clipBytes, { kind: 'video', name: 'vc.mp4', durationSec: 1 });
    const voiceA = await seedAsset(srcProject.id, srcProject.rootDir, 'assets/audio/va.wav', makeToneWav(600, 0.7), {
      kind: 'audio', name: 'va.wav', durationSec: 0.7, role: 'voiceover',
    });
    const st1 = await seedAsset(srcProject.id, srcProject.rootDir, 'assets/audio/st1.wav', makeToneWav(400, 1.2), {
      kind: 'audio', name: 'st1.wav', durationSec: 1.2, role: 'voiceover',
    });
    const st2 = await seedAsset(srcProject.id, srcProject.rootDir, 'assets/audio/st2.wav', makeToneWav(800, 0.9), {
      kind: 'audio', name: 'st2.wav', durationSec: 0.9, role: 'voiceover',
    });

    const nodes: CanvasNode[] = [
      {
        id: 'script-1',
        type: 'script',
        position: { x: 0, y: 0 },
        data: {
          label: 'Bound A Script',
          nodeType: 'script',
          status: 'completed',
          scriptShots: [
            { id: 'sa', index: 1, title: 'Shot A', scene: 'A', visualPrompt: 'A', durationSec: 1, dialogue: 'Caption A', videoNodeId: 'vid-a', audioNodeId: 'aud-a' },
          ],
        },
      },
      { id: 'vid-a', type: 'video', position: { x: 100, y: 0 }, data: { label: 'Clip A', nodeType: 'video', status: 'completed', outputAssets: [vidA] } },
      { id: 'vid-b', type: 'video', position: { x: 200, y: 0 }, data: { label: 'Clip B', nodeType: 'video', status: 'completed', outputAssets: [vidB] } },
      { id: 'vid-c', type: 'video', position: { x: 300, y: 0 }, data: { label: 'Clip C', nodeType: 'video', status: 'completed', outputAssets: [vidC] } },
      { id: 'aud-a', type: 'audio', position: { x: 100, y: 200 }, data: { label: 'Voice A 0.7s', nodeType: 'audio', status: 'completed', audioTrackKind: 'voiceover', outputAssets: [voiceA] } },
      { id: 'aud-st1', type: 'audio', position: { x: 200, y: 200 }, data: { label: 'Standalone 1.2s', nodeType: 'audio', status: 'completed', audioTrackKind: 'voiceover', outputAssets: [st1] } },
      { id: 'aud-st2', type: 'audio', position: { x: 300, y: 200 }, data: { label: 'Standalone 0.9s', nodeType: 'audio', status: 'completed', audioTrackKind: 'voiceover', outputAssets: [st2] } },
      { id: 'editor', type: 'editor', position: { x: 500, y: 0 }, data: { label: 'Editor', nodeType: 'editor', status: 'idle', width: 160, height: 90, aspectRatio: '16:9' } },
    ];
    const edges: CanvasDocument['edges'] = [
      ...(mode !== 'inferred' ? [{ id: 'e-s-ed', source: 'script-1', target: 'editor' }] : []),
      { id: 'e-va-ed', source: 'vid-a', target: 'editor' },
      { id: 'e-vb-ed', source: 'vid-b', target: 'editor' },
      { id: 'e-vc-ed', source: 'vid-c', target: 'editor' },
      { id: 'e-a-ed', source: 'aud-a', target: 'editor' },
      { id: 'e-st1-ed', source: 'aud-st1', target: 'editor' },
      { id: 'e-st2-ed', source: 'aud-st2', target: 'editor' },
    ];

    const updated = await server.store.updateCanvas(srcProject.id, srcCanvas.id, { nodes, edges });
    let renderProjectId = srcProject.id;
    let renderCanvas = updated;
    let renderEditorId = 'editor';
    if (mode === 'zip') {
      const { buffer: zipBuffer } = await exportProjectZip(server.store, srcProject.id);
      const { project: dstProject } = await server.store.createProject({ name: 'Imported Packed No Overlap' });
      const imported = await importCanvasFromZip(server.store, dstProject.id, zipBuffer);
      const importedEditor = imported.nodes.find(n => n.type === 'editor');
      assert.ok(importedEditor, 'imported canvas must have editor node');
      renderProjectId = dstProject.id;
      renderCanvas = imported;
      renderEditorId = importedEditor.id;
    }

    const { srt, pcm } = await inspectRenderedMp4(await stitchCanvas(renderProjectId, renderCanvas, { nodeId: renderEditorId }));
    assert.match(srt, /00:00:00,000 --> .*\r?\nCaption A/);
    // Line 1 (600Hz, 0.7s): plays 0.0..0.7s alone
    assert.equal(toneAudible(pcm, 0.15, 600), true, 'bound A (600Hz) must start at 0s');
    assert.equal(toneAudible(pcm, 0.55, 600), true, 'bound A must finish at 0.7s');
    assert.equal(toneAudible(pcm, 0.3, 400), false, 'packed standalone 1 (400Hz) must not overlap bound A');
    assert.equal(toneAudible(pcm, 0.3, 800), false, 'final standalone 2 (800Hz) must not overlap bound A');
    // Line 2 (400Hz, 1.2s): packed at 0.7..1.9s alone
    assert.equal(toneAudible(pcm, 0.85, 600), false, 'bound A must be finished before standalone 1 starts');
    assert.equal(toneAudible(pcm, 0.85, 400), true, 'packed standalone 1 (400Hz) must start at 0.7s');
    assert.equal(toneAudible(pcm, 1.35, 400), true, 'packed standalone 1 must continue through 1.9s');
    assert.equal(toneAudible(pcm, 1.75, 400), true, 'packed standalone 1 tail must be audible at 1.75s');
    assert.equal(toneAudible(pcm, 1.15, 800), false, 'final standalone 2 (800Hz) must not overlap packed standalone 1 at 1.15s');
    assert.equal(toneAudible(pcm, 1.6, 800), false, 'final standalone 2 (800Hz) must not overlap packed standalone 1 at 1.6s');
    // Line 3 (800Hz, 0.9s): plays 2.0..2.9s alone after standalone 1 finishes
    assert.equal(toneAudible(pcm, 2.1, 400), false, 'packed standalone 1 must finish before final line begins');
    assert.equal(toneAudible(pcm, 2.15, 800), true, 'final standalone 2 (800Hz) must begin at 2.0s');
    assert.equal(toneAudible(pcm, 2.75, 800), true, 'final standalone 2 tail must finish cleanly at 2.9s');
  });
}

test('#940 regression: orderIndexedVoiceovers + alignSequentialAudioTracks keeps 1s/1s/8s/5s packed schedule aligned at 2s/5s/8s/11s', async t => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'packed-cursor-'));
  t.after(() => rm(root, { recursive: true, force: true }));

  const pngBytes = makeValidPng(160, 90);
  const imgPaths = await Promise.all(['a.png', 'b.png', 'c.png', 'd.png'].map(async name => {
    const file = path.join(root, name);
    await writeFile(file, pngBytes);
    return file;
  }));
  const audioPaths = await Promise.all(['b2.wav', 's1.wav', 's2.wav', 'b3.wav'].map(async (name, i) => {
    const file = path.join(root, name);
    await writeFile(file, makeToneWav(400 + i * 100, 3));
    return file;
  }));

  const clips = [
    { path: imgPaths[0], durationSec: 1 },
    { path: imgPaths[1], durationSec: 1 },
    { path: imgPaths[2], durationSec: 8 },
    { path: imgPaths[3], durationSec: 5 },
  ];
  const tracks = [
    { path: audioPaths[0], role: 'voiceover' as const, clipIndex: 2 },
    { path: audioPaths[1], role: 'voiceover' as const },
    { path: audioPaths[2], role: 'voiceover' as const },
    { path: audioPaths[3], role: 'voiceover' as const, clipIndex: 3 },
  ];

  const ordered = await orderIndexedVoiceovers(tracks, clips);
  const aligned = await alignSequentialAudioTracks(clips, ordered);
  assert.deepEqual(
    aligned.map(track => track.startSec),
    [2, 5, 8, 11],
    'packed standalone tracks must advance both time and slot cursors consistently through alignment',
  );
});

for (const directScript of [true, false]) {
  for (const boundLast of [false, true]) {
    test(`#940 regression (${directScript ? 'direct' : 'inferred'}, ${boundLast ? 'bound-last' : 'bound-mid'}): inaccurate FIRST clip durationSec=2 on a 1s clip preserves entire 1.8s recording`, async t => {
      const { server, clipBytes, seedAsset, stitchCanvas } = await setupRenderFixture(t);
      const { project, canvas } = await server.store.createProject({ name: `Stale First Clip ${directScript} ${boundLast}` });

      // First clip stored metadata claims 2s, but actual footage is 1s.
      const vidA = await seedAsset(project.id, project.rootDir, 'assets/videos/va.mp4', clipBytes, { kind: 'video', name: 'va.mp4', durationSec: 2 });
      const vidB = await seedAsset(project.id, project.rootDir, 'assets/videos/vb.mp4', clipBytes, { kind: 'video', name: 'vb.mp4', durationSec: 1 });
      const vidC = await seedAsset(project.id, project.rootDir, 'assets/videos/vc.mp4', clipBytes, { kind: 'video', name: 'vc.mp4', durationSec: 1 });
      const vidD = await seedAsset(project.id, project.rootDir, 'assets/videos/vd.mp4', clipBytes, { kind: 'video', name: 'vd.mp4', durationSec: 1 });
      const st1 = await seedAsset(project.id, project.rootDir, 'assets/audio/st1.wav', makeToneWav(400, 1.05), {
        kind: 'audio', name: 'st1.wav', durationSec: 1.05, role: 'voiceover',
      });
      const voiceB = await seedAsset(project.id, project.rootDir, 'assets/audio/vb.wav', makeToneWav(600, 0.7), {
        kind: 'audio', name: 'vb.wav', durationSec: 0.7, role: 'voiceover',
      });
      const st2 = await seedAsset(project.id, project.rootDir, 'assets/audio/st2.wav', makeToneWav(800, 1.8), {
        kind: 'audio', name: 'st2.wav', durationSec: 1.8, role: 'voiceover',
      });

      const nodes: CanvasNode[] = [
        {
          id: 'script-1',
          type: 'script',
          position: { x: 0, y: 0 },
          data: {
            label: 'Bound B Script',
            nodeType: 'script',
            status: 'completed',
            scriptShots: [
              { id: 'sb', index: 1, title: 'Shot B', scene: 'B', visualPrompt: 'B', durationSec: 1, dialogue: 'Caption B', videoNodeId: 'vid-b', audioNodeId: 'aud-b' },
            ],
          },
        },
        { id: 'vid-a', type: 'video', position: { x: 100, y: 0 }, data: { label: 'Clip A', nodeType: 'video', status: 'completed', outputAssets: [vidA] } },
        { id: 'vid-b', type: 'video', position: { x: 200, y: 0 }, data: { label: 'Clip B', nodeType: 'video', status: 'completed', outputAssets: [vidB] } },
        { id: 'vid-c', type: 'video', position: { x: 300, y: 0 }, data: { label: 'Clip C', nodeType: 'video', status: 'completed', outputAssets: [vidC] } },
        { id: 'vid-d', type: 'video', position: { x: 400, y: 0 }, data: { label: 'Clip D', nodeType: 'video', status: 'completed', outputAssets: [vidD] } },
        { id: 'aud-st1', type: 'audio', position: { x: 100, y: 200 }, data: { label: 'Standalone 1.05s', nodeType: 'audio', status: 'completed', audioTrackKind: 'voiceover', outputAssets: [st1] } },
        { id: 'aud-b', type: 'audio', position: { x: 200, y: 200 }, data: { label: 'Voice B', nodeType: 'audio', status: 'completed', audioTrackKind: 'voiceover', outputAssets: [voiceB] } },
        { id: 'aud-st2', type: 'audio', position: { x: 300, y: 200 }, data: { label: 'Final 1.8s', nodeType: 'audio', status: 'completed', audioTrackKind: 'voiceover', outputAssets: [st2] } },
        { id: 'editor', type: 'editor', position: { x: 600, y: 0 }, data: { label: 'Editor', nodeType: 'editor', status: 'idle', width: 160, height: 90, aspectRatio: '16:9' } },
      ];
      const audioEdges: CanvasDocument['edges'] = boundLast
        ? [
            { id: 'e-st1-ed', source: 'aud-st1', target: 'editor' },
            { id: 'e-st2-ed', source: 'aud-st2', target: 'editor' },
            { id: 'e-b-ed', source: 'aud-b', target: 'editor' },
          ]
        : [
            { id: 'e-st1-ed', source: 'aud-st1', target: 'editor' },
            { id: 'e-b-ed', source: 'aud-b', target: 'editor' },
            { id: 'e-st2-ed', source: 'aud-st2', target: 'editor' },
          ];
      const edges: CanvasDocument['edges'] = [
        ...(directScript ? [{ id: 'e-s-ed', source: 'script-1', target: 'editor' }] : []),
        { id: 'e-va-ed', source: 'vid-a', target: 'editor' },
        { id: 'e-vb-ed', source: 'vid-b', target: 'editor' },
        { id: 'e-vc-ed', source: 'vid-c', target: 'editor' },
        { id: 'e-vd-ed', source: 'vid-d', target: 'editor' },
        ...audioEdges,
      ];

      const updated = await server.store.updateCanvas(project.id, canvas.id, { nodes, edges });
      const { pcm } = await inspectRenderedMp4(await stitchCanvas(project.id, updated, { nodeId: 'editor' }));

      assert.equal(toneAudible(pcm, 0.15, 400), true, 'first standalone (400Hz) must start at 0s');
      assert.equal(toneAudible(pcm, 1.15, 600), true, 'bound B (600Hz) must play on actual clip B after first standalone');
      assert.equal(toneAudible(pcm, 2.1, 800), true, 'final 1.8s recording (800Hz) must start at 2.0s');
      assert.equal(toneAudible(pcm, 2.9, 800), true, 'final 1.8s recording midpoint must remain audible');
      assert.equal(toneAudible(pcm, 3.65, 800), true, 'entire 1.8s recording must remain audible through 3.8s despite inaccurate first-clip durationSec');
      assert.equal(toneAudible(pcm, 1.3, 800), false, 'final 1.8s recording must not overlap bound B');
    });
  }
}

test('#940 regression: retained source audio outlasting picture keeps shot 2 dialogue, caption, and clip audio aligned', async t => {
  const { server, root, clipBytes, seedAsset, stitchCanvas } = await setupRenderFixture(t);
  const clipWithTail = path.join(root, 'clip-audio-tail.mp4');
  await exec('ffmpeg', [
    '-y',
    '-f', 'lavfi', '-i', 'color=c=blue:s=160x90:d=1:r=24',
    '-f', 'lavfi', '-i', 'sine=frequency=300:duration=2:sample_rate=44100',
    '-c:v', 'libx264', '-pix_fmt', 'yuv420p',
    '-c:a', 'aac', '-b:a', '128k',
    clipWithTail,
  ]);
  const clipWithTailBytes = await readFile(clipWithTail);

  const cases: Array<{
    name: string;
    nodeKeepClipAudio?: boolean;
    reqKeepClipAudio?: boolean;
    expectedStartSec: number;
    expectOriginalAudio: boolean;
  }> = [
    { name: 'default keepClipAudio=true', expectedStartSec: 2, expectOriginalAudio: true },
    { name: 'explicit keepClipAudio=false', reqKeepClipAudio: false, expectedStartSec: 1, expectOriginalAudio: false },
    { name: 'node keepClipAudio=false with omitted request flag retains audio', nodeKeepClipAudio: false, expectedStartSec: 2, expectOriginalAudio: true },
    { name: 'node keepClipAudio=true with explicit request keepClipAudio=false mutes audio', nodeKeepClipAudio: true, reqKeepClipAudio: false, expectedStartSec: 1, expectOriginalAudio: false },
  ];

  for (const tc of cases) {
    const { project, canvas } = await server.store.createProject({ name: `Audio Tail ${tc.name}` });
    const vid1 = await seedAsset(project.id, project.rootDir, 'assets/videos/v1.mp4', clipWithTailBytes, { kind: 'video', name: 'v1.mp4' });
    const vid2 = await seedAsset(project.id, project.rootDir, 'assets/videos/v2.mp4', clipBytes, { kind: 'video', name: 'v2.mp4' });
    const voice2 = await seedAsset(project.id, project.rootDir, 'assets/audio/v2.wav', makeToneWav(900, 0.7), {
      kind: 'audio', name: 'v2.wav', durationSec: 0.7, role: 'voiceover',
    });

    const nodes: CanvasNode[] = [
      {
        id: 'script-1',
        type: 'script',
        position: { x: 0, y: 0 },
        data: {
          label: 'Audio Tail Script',
          nodeType: 'script',
          status: 'completed',
          scriptShots: [
            { id: 's1', index: 0, title: 'Shot 1', scene: '1', visualPrompt: '1', durationSec: 1, dialogue: '', videoNodeId: 'vid-1' },
            { id: 's2', index: 1, title: 'Shot 2', scene: '2', visualPrompt: '2', durationSec: 1, dialogue: 'Second Shot Line', videoNodeId: 'vid-2', audioNodeId: 'aud-2' },
          ],
        },
      },
      { id: 'vid-1', type: 'video', position: { x: 100, y: 0 }, data: { label: 'Clip 1', nodeType: 'video', status: 'completed', outputAssets: [vid1] } },
      { id: 'vid-2', type: 'video', position: { x: 200, y: 0 }, data: { label: 'Clip 2', nodeType: 'video', status: 'completed', outputAssets: [vid2] } },
      { id: 'aud-2', type: 'audio', position: { x: 200, y: 200 }, data: { label: 'Voice 2', nodeType: 'audio', status: 'completed', audioTrackKind: 'voiceover', outputAssets: [voice2] } },
      {
        id: 'editor',
        type: 'editor',
        position: { x: 400, y: 0 },
        data: {
          label: 'Editor',
          nodeType: 'editor',
          status: 'idle',
          width: 160,
          height: 90,
          aspectRatio: '16:9',
          ...(tc.nodeKeepClipAudio !== undefined ? { keepClipAudio: tc.nodeKeepClipAudio } : {}),
        },
      },
    ];
    const edges: CanvasDocument['edges'] = [
      { id: 'e-s-ed', source: 'script-1', target: 'editor' },
      { id: 'e-v1-ed', source: 'vid-1', target: 'editor' },
      { id: 'e-v2-ed', source: 'vid-2', target: 'editor' },
      { id: 'e-a2-ed', source: 'aud-2', target: 'editor' },
    ];
    const updated = await server.store.updateCanvas(project.id, canvas.id, { nodes, edges });
    const reqBody: Record<string, unknown> = { nodeId: 'editor' };
    if (tc.reqKeepClipAudio !== undefined) reqBody.keepClipAudio = tc.reqKeepClipAudio;
    const { srt, pcm } = await inspectRenderedMp4(await stitchCanvas(project.id, updated, reqBody));

    const expectedStamp = tc.expectedStartSec === 2 ? '00:00:02,000' : '00:00:01,000';
    assert.ok(srt.includes(expectedStamp), `${tc.name}: expected caption start ${expectedStamp}, got:\n${srt}`);
    assert.equal(
      toneAudible(pcm, tc.expectedStartSec + 0.15, 900),
      true,
      `${tc.name}: shot 2 dialogue (900Hz) must play at ${tc.expectedStartSec}s`,
    );
    if (tc.expectedStartSec === 2) {
      assert.equal(toneAudible(pcm, 1.2, 900), false, `${tc.name}: shot 2 dialogue must not start early at 1s`);
    }
    assert.equal(
      toneAudible(pcm, 0.3, 300),
      tc.expectOriginalAudio,
      `${tc.name}: original clip audio presence mismatch`,
    );
    if (tc.expectOriginalAudio) {
      assert.equal(toneAudible(pcm, 1.5, 300), true, `${tc.name}: original audio tail must remain audible through 2s`);
    }
  }
});

test('#940 regression: unused secondary audio stream does not delay next shot picture, caption, or dialogue', async t => {
  const { server, root, clipBytes, seedAsset, stitchCanvas } = await setupRenderFixture(t);
  const dualAudioClip = path.join(root, 'clip-dual-audio.mp4');
  await exec('ffmpeg', [
    '-y',
    '-f', 'lavfi', '-i', 'color=c=blue:s=160x90:d=1:r=24',
    '-f', 'lavfi', '-i', 'sine=frequency=300:duration=1:sample_rate=44100',
    '-f', 'lavfi', '-i', 'sine=frequency=500:duration=4:sample_rate=44100',
    '-map', '0:v:0', '-map', '1:a:0', '-map', '2:a:0',
    '-c:v', 'libx264', '-pix_fmt', 'yuv420p',
    '-c:a', 'aac', '-b:a', '128k',
    dualAudioClip,
  ]);
  const dualBytes = await readFile(dualAudioClip);

  const { project, canvas } = await server.store.createProject({ name: 'Unused Secondary Audio' });
  const vid1 = await seedAsset(project.id, project.rootDir, 'assets/videos/v1.mp4', dualBytes, { kind: 'video', name: 'v1.mp4' });
  const vid2 = await seedAsset(project.id, project.rootDir, 'assets/videos/v2.mp4', clipBytes, { kind: 'video', name: 'v2.mp4' });
  const voice2 = await seedAsset(project.id, project.rootDir, 'assets/audio/v2.wav', makeToneWav(900, 0.7), {
    kind: 'audio', name: 'v2.wav', durationSec: 0.7, role: 'voiceover',
  });

  const nodes: CanvasNode[] = [
    {
      id: 'script-1',
      type: 'script',
      position: { x: 0, y: 0 },
      data: {
        label: 'Dual Audio Script',
        nodeType: 'script',
        status: 'completed',
        scriptShots: [
          { id: 's1', index: 0, title: 'Shot 1', scene: '1', visualPrompt: '1', durationSec: 1, dialogue: '', videoNodeId: 'vid-1' },
          { id: 's2', index: 1, title: 'Shot 2', scene: '2', visualPrompt: '2', durationSec: 1, dialogue: 'Shot Two Dual', videoNodeId: 'vid-2', audioNodeId: 'aud-2' },
        ],
      },
    },
    { id: 'vid-1', type: 'video', position: { x: 100, y: 0 }, data: { label: 'Clip 1', nodeType: 'video', status: 'completed', outputAssets: [vid1] } },
    { id: 'vid-2', type: 'video', position: { x: 200, y: 0 }, data: { label: 'Clip 2', nodeType: 'video', status: 'completed', outputAssets: [vid2] } },
    { id: 'aud-2', type: 'audio', position: { x: 200, y: 200 }, data: { label: 'Voice 2', nodeType: 'audio', status: 'completed', audioTrackKind: 'voiceover', outputAssets: [voice2] } },
    { id: 'editor', type: 'editor', position: { x: 400, y: 0 }, data: { label: 'Editor', nodeType: 'editor', status: 'idle', width: 160, height: 90, aspectRatio: '16:9' } },
  ];
  const edges: CanvasDocument['edges'] = [
    { id: 'e-s-ed', source: 'script-1', target: 'editor' },
    { id: 'e-v1-ed', source: 'vid-1', target: 'editor' },
    { id: 'e-v2-ed', source: 'vid-2', target: 'editor' },
    { id: 'e-a2-ed', source: 'aud-2', target: 'editor' },
  ];
  const updated = await server.store.updateCanvas(project.id, canvas.id, { nodes, edges });
  const { srt, pcm } = await inspectRenderedMp4(await stitchCanvas(project.id, updated, { nodeId: 'editor' }));

  assert.ok(srt.includes('00:00:01,000'), `unused secondary audio stream must not delay caption past 1s:\n${srt}`);
  assert.equal(toneAudible(pcm, 1.15, 900), true, 'shot 2 dialogue (900Hz) must start at 1s');
});

test('#940 regression: pre-timed voiceovers advance SFX fallback cursor so extra SFX do not pile up at 0s', async t => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'editor-sfx-fallback-'));
  t.after(async () => {
    await rm(root, { recursive: true, force: true });
  });

  const clipPath = path.join(root, 'c5.png');
  await writeFile(clipPath, makeValidPng());
  const voice1 = path.join(root, 'v1.wav');
  const voice2 = path.join(root, 'v2.wav');
  const sfx1 = path.join(root, 'sfx1.wav');
  const sfx2 = path.join(root, 'sfx2.wav');
  await writeFile(voice1, makeToneWav(400, 1));
  await writeFile(voice2, makeToneWav(600, 1));
  await writeFile(sfx1, makeToneWav(800, 0.5));
  await writeFile(sfx2, makeToneWav(1000, 0.5));

  const clips = [{ path: clipPath, durationSec: 5 }];
  const tracks = [
    { path: voice1, role: 'voiceover' as const, clipIndex: 0 },
    { path: voice2, role: 'voiceover' as const },
    { path: sfx1, role: 'sfx' as const },
    { path: sfx2, role: 'sfx' as const },
  ];

  const ordered = await orderIndexedVoiceovers(tracks, clips);
  const aligned = await alignSequentialAudioTracks(clips, ordered);
  const sfxStarts = aligned.filter(track => track.role === 'sfx').map(track => track.startSec);
  assert.deepEqual(sfxStarts, [0, 2], 'second SFX beyond clip slots must fall back to narration end (2s), not 0s');
});

test('#940 regression: full-range trim preserves delayed primary audio (1.05s start, 0.45s dur) while ignoring unused secondary audio', async t => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'editor-delayed-audio-'));
  t.after(() => rm(root, { recursive: true, force: true }));

  const delayedClip = path.join(root, 'delayed-audio.mp4');
  const nextClip = path.join(root, 'next.mp4');
  const outMp4 = path.join(root, 'out.mp4');
  await exec('ffmpeg', [
    '-y',
    '-f', 'lavfi', '-i', 'color=c=red:s=160x90:d=1:r=24',
    '-itsoffset', '1.05', '-f', 'lavfi', '-i', 'sine=frequency=440:duration=0.45:sample_rate=44100',
    '-f', 'lavfi', '-i', 'sine=frequency=700:duration=3:sample_rate=44100',
    '-map', '0:v:0', '-map', '1:a:0', '-map', '2:a:0',
    '-c:v', 'libx264', '-pix_fmt', 'yuv420p', '-c:a', 'aac', '-b:a', '128k',
    delayedClip,
  ]);
  await exec('ffmpeg', [
    '-y', '-f', 'lavfi', '-i', 'color=c=blue:s=160x90:d=1:r=24',
    '-f', 'lavfi', '-i', 'anullsrc=channel_layout=stereo:sample_rate=44100:duration=1',
    '-map', '0:v:0', '-map', '1:a:0', '-c:v', 'libx264', '-pix_fmt', 'yuv420p', '-c:a', 'aac', nextClip,
  ]);

  const probe = await ffmpegMedia.probeMedia(delayedClip);
  const fullRangeEnd = (probe.audioDurationSec ?? 0) + (probe.audioStartSec ?? 0);
  assert.ok(fullRangeEnd >= 1.45 && fullRangeEnd <= 1.6, `expected primary audio end ~1.5s, got ${fullRangeEnd}`);

  await ffmpegMedia.stitchClips({
    clips: [
      { path: delayedClip, trimStartSec: 0, trimEndSec: probe.durationSec },
      { path: nextClip, muted: true, trimStartSec: 0, trimEndSec: 1 },
    ],
    outputPath: outMp4,
    width: 160,
    height: 90,
    fps: 24,
    keepClipAudio: true,
  });

  const renderedProbe = await ffmpegMedia.probeMedia(outMp4);
  const renderedDur = renderedProbe.videoDurationSec ?? renderedProbe.durationSec;
  assert.ok(renderedDur >= 2.4 && renderedDur <= 2.65, `expected ~2.5s export (1.5s delayed audio + 1s next clip, ignoring 3s secondary), got ${renderedDur}`);

  const { stdout: pcm } = await exec('ffmpeg', [
    '-v', 'error', '-i', outMp4, '-f', 's16le', '-ac', '1', '-ar', '8000', 'pipe:1',
  ], { encoding: 'buffer', maxBuffer: 20 * 1024 * 1024 });
  assert.equal(toneAudible(pcm, 1.2, 440), true, 'delayed primary audio recording (440Hz at 1.05..1.50s) must remain audible');
  assert.equal(toneAudible(pcm, 1.8, 440), false, 'delayed primary audio must end before shot 2');
});

test('#940 regression: late-starting video (0.75s offset) keeps shot 2 dialogue and caption aligned with rendered picture when enabled and muted', async t => {
  const { server, root, clipBytes, seedAsset, stitchCanvas } = await setupRenderFixture(t);
  const baseTmp = path.join(root, 'base-late.mp4');
  const lateVid = path.join(root, 'late-vid-075.mp4');
  await exec('ffmpeg', [
    '-y',
    '-f', 'lavfi', '-i', 'color=c=red:s=160x90:d=2.04:r=24',
    '-f', 'lavfi', '-i', 'sine=frequency=300:duration=2.79:sample_rate=44100',
    '-map', '0:v:0', '-map', '1:a:0', '-c:v', 'libx264', '-pix_fmt', 'yuv420p', '-c:a', 'aac', baseTmp,
  ]);
  await exec('ffmpeg', [
    '-y', '-itsoffset', '0.75', '-i', baseTmp, '-i', baseTmp, '-map', '0:v:0', '-map', '1:a:0', '-c', 'copy', lateVid,
  ]);
  const lateProbe = await ffmpegMedia.probeMedia(lateVid);
  assert.ok((lateProbe.videoStartSec ?? 0) >= 0.7, `expected videoStartSec >= 0.7, got ${lateProbe.videoStartSec}`);
  const lateBytes = await readFile(lateVid);

  for (const keepClipAudio of [true, false]) {
    const { project, canvas } = await server.store.createProject({ name: `Late Vid keep=${keepClipAudio}` });
    const vid1 = await seedAsset(project.id, project.rootDir, 'assets/videos/v1.mp4', lateBytes, {
      kind: 'video', name: 'v1.mp4', durationSec: lateProbe.durationSec,
    });
    const vid2 = await seedAsset(project.id, project.rootDir, 'assets/videos/v2.mp4', clipBytes, { kind: 'video', name: 'v2.mp4' });
    const voice2 = await seedAsset(project.id, project.rootDir, 'assets/audio/v2.wav', makeToneWav(900, 0.5), {
      kind: 'audio', name: 'v2.wav', durationSec: 0.5, role: 'voiceover',
    });
    const nodes: CanvasNode[] = [
      {
        id: 'script-1', type: 'script', position: { x: 0, y: 0 },
        data: {
          label: 'Late Vid Script', nodeType: 'script', status: 'completed',
          scriptShots: [
            { id: 's1', index: 0, title: 'Shot 1', scene: '1', visualPrompt: '1', durationSec: lateProbe.durationSec, dialogue: '', videoNodeId: 'vid-1' },
            { id: 's2', index: 1, title: 'Shot 2', scene: '2', visualPrompt: '2', durationSec: 1, dialogue: 'Late Vid Shot Two', videoNodeId: 'vid-2', audioNodeId: 'aud-2' },
          ],
        },
      },
      { id: 'vid-1', type: 'video', position: { x: 100, y: 0 }, data: { label: 'Clip 1', nodeType: 'video', status: 'completed', outputAssets: [vid1] } },
      { id: 'vid-2', type: 'video', position: { x: 200, y: 0 }, data: { label: 'Clip 2', nodeType: 'video', status: 'completed', outputAssets: [vid2] } },
      { id: 'aud-2', type: 'audio', position: { x: 200, y: 200 }, data: { label: 'Voice 2', nodeType: 'audio', status: 'completed', audioTrackKind: 'voiceover', outputAssets: [voice2] } },
      { id: 'editor', type: 'editor', position: { x: 400, y: 0 }, data: { label: 'Editor', nodeType: 'editor', status: 'idle', width: 160, height: 90, aspectRatio: '16:9', keepClipAudio } },
    ];
    const edges: CanvasDocument['edges'] = [
      { id: 'e-s-ed', source: 'script-1', target: 'editor' },
      { id: 'e-v1-ed', source: 'vid-1', target: 'editor' },
      { id: 'e-v2-ed', source: 'vid-2', target: 'editor' },
      { id: 'e-a2-ed', source: 'aud-2', target: 'editor' },
    ];
    const updated = await server.store.updateCanvas(project.id, canvas.id, { nodes, edges });
    const { srt, pcm } = await inspectRenderedMp4(await stitchCanvas(project.id, updated, { nodeId: 'editor', keepClipAudio }));

    assert.match(srt, /00:00:02,7\d\d -->/, `keepClipAudio=${keepClipAudio}: caption must start near 2.79s, got:\n${srt}`);
    assert.equal(toneAudible(pcm, 2.15, 900), false, `keepClipAudio=${keepClipAudio}: shot 2 narration must NOT play early at 2.15s over shot 1`);
    assert.equal(toneAudible(pcm, 2.95, 900), true, `keepClipAudio=${keepClipAudio}: shot 2 narration must play at ~2.79s with shot 2 picture`);
  }
});

test('#940 regression: 3s Matroska clip with video starting 1s or 2s late keeps shot 2 dialogue and caption aligned without double-adding offset', async t => {
  const { server, root, clipBytes, seedAsset, stitchCanvas } = await setupRenderFixture(t);

  for (const offsetSec of [1, 2]) {
    const mkvPath = path.join(root, `late-mkv-${offsetSec}.mkv`);
    await exec('ffmpeg', [
      '-y',
      '-f', 'lavfi', '-itsoffset', String(offsetSec), '-i', `color=c=red:s=160x90:d=${3 - offsetSec}:r=24`,
      '-f', 'lavfi', '-i', 'sine=frequency=300:duration=3:sample_rate=44100',
      '-map', '0:v:0', '-map', '1:a:0', '-c:v', 'libx264', '-pix_fmt', 'yuv420p', '-c:a', 'aac',
      mkvPath,
    ]);
    const mkvBytes = await readFile(mkvPath);

    for (const keepClipAudio of [true, false]) {
      const { project, canvas } = await server.store.createProject({ name: `MKV off=${offsetSec} keep=${keepClipAudio}` });
      const vid1 = await seedAsset(project.id, project.rootDir, `assets/videos/v1-${offsetSec}.mkv`, mkvBytes, { kind: 'video', name: `v1-${offsetSec}.mkv` });
      const vid2 = await seedAsset(project.id, project.rootDir, 'assets/videos/v2.mp4', clipBytes, { kind: 'video', name: 'v2.mp4' });
      const voice2 = await seedAsset(project.id, project.rootDir, 'assets/audio/v2.wav', makeToneWav(900, 0.5), {
        kind: 'audio', name: 'v2.wav', durationSec: 0.5, role: 'voiceover',
      });
      const nodes: CanvasNode[] = [
        {
          id: 'script-1', type: 'script', position: { x: 0, y: 0 },
          data: {
            label: 'MKV Script', nodeType: 'script', status: 'completed',
            scriptShots: [
              { id: 's1', index: 0, title: 'Shot 1', scene: '1', visualPrompt: '1', durationSec: 3, dialogue: '', videoNodeId: 'vid-1' },
              { id: 's2', index: 1, title: 'Shot 2', scene: '2', visualPrompt: '2', durationSec: 1, dialogue: 'MKV Shot Two', videoNodeId: 'vid-2', audioNodeId: 'aud-2' },
            ],
          },
        },
        { id: 'vid-1', type: 'video', position: { x: 100, y: 0 }, data: { label: 'Clip 1', nodeType: 'video', status: 'completed', outputAssets: [vid1] } },
        { id: 'vid-2', type: 'video', position: { x: 200, y: 0 }, data: { label: 'Clip 2', nodeType: 'video', status: 'completed', outputAssets: [vid2] } },
        { id: 'aud-2', type: 'audio', position: { x: 200, y: 200 }, data: { label: 'Voice 2', nodeType: 'audio', status: 'completed', audioTrackKind: 'voiceover', outputAssets: [voice2] } },
        { id: 'editor', type: 'editor', position: { x: 400, y: 0 }, data: { label: 'Editor', nodeType: 'editor', status: 'idle', width: 160, height: 90, aspectRatio: '16:9', keepClipAudio } },
      ];
      const edges: CanvasDocument['edges'] = [
        { id: 'e-s-ed', source: 'script-1', target: 'editor' },
        { id: 'e-v1-ed', source: 'vid-1', target: 'editor' },
        { id: 'e-v2-ed', source: 'vid-2', target: 'editor' },
        { id: 'e-a2-ed', source: 'aud-2', target: 'editor' },
      ];
      const updated = await server.store.updateCanvas(project.id, canvas.id, { nodes, edges });
      const { srt, pcm } = await inspectRenderedMp4(await stitchCanvas(project.id, updated, { nodeId: 'editor', keepClipAudio }));

      assert.match(srt, /00:00:03,0\d\d -->/, `MKV offset=${offsetSec} keep=${keepClipAudio}: caption must start near 3.0s, got:\n${srt}`);
      assert.equal(toneAudible(pcm, 3.2, 900), true, `MKV offset=${offsetSec} keep=${keepClipAudio}: shot 2 dialogue must play at ~3.0s`);
    }
  }
});


