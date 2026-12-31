import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { chmod, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { promisify } from 'node:util';
import type { AssetRef, CanvasNode } from '../shared/types.ts';
import { canvasSources } from '../shared/stitch-sources.ts';
import { alignSequentialAudioTracks, resolveMediaBinaries } from '../server/media/ffmpeg.ts';
import { exportProjectZip, importCanvasFromZip } from '../server/projects/archive.ts';
import { orderIndexedVoiceovers, planVoiceovers, type VoiceoverLine } from '../server/workflows/editor-shots.ts';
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

const HZ: Record<string, number> = { B: 400, X: 600, Y: 800, Z: 1000 };

/** `voices` are in canvas order, `starts` in seconds. B belongs to the second clip. */
const cases: Array<{ clips: number[]; voices: Array<[string, number]>; starts: Record<string, number> }> = [
  // B can wait and still finish in its clip. The first two waits are below 500 ms. In the last two, B waits
  // for longer than the narration that this saves.
  ...([[3, 4, 3.2, 3.4], [3, 4, 3.2, 3.49], [3, 4, 3.2, 3.51], [3, 4, 3.2, 3.6], [2, 4, 1.9, 3.6], [3, 6, 2.9, 5.8]])
    .flatMap(([first, second, dialogue, narration]) =>
      ([[['B', dialogue], ['Z', narration]], [['Z', narration], ['B', dialogue]]] as Array<Array<[string, number]>>)
        .map(voices => ({ clips: [first, second], voices, starts: { Z: 0, B: narration } }))),
  // Shorter narration takes the time before the dialogue if an earlier recording is too long for it.
  { clips: [2, 4], voices: [['B', 1.2], ['Z', 2.8], ['Y', 0.6], ['X', 0.6]], starts: { Y: 0, X: 0.6, B: 2, Z: 3.2 } },
  { clips: [2, 4], voices: [['B', 1.2], ['Z', 2.8], ['Y', 1.2]], starts: { Y: 0, B: 2, Z: 3.2 } },
];

for (const { clips, voices, starts } of cases) {
  test(`#940: ZIP export of ${clips.join('s+')}s clips plays ${voices.map(([id, sec]) => `${id} ${sec}s`).join(', ')} in full`, async t => {
    const root = await mkdtemp(path.join(os.tmpdir(), 'editor-voice-order-'));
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
    const { project, canvas } = await server.store.createProject({ name: 'Voiceover Order' });
    const media = async (id: string, x: number, kind: 'audio' | 'video', bytes: Buffer, durationSec: number): Promise<CanvasNode> => {
      const relativePath = `assets/${kind === 'audio' ? 'audio' : 'videos'}/${id}.${kind === 'audio' ? 'wav' : 'mp4'}`;
      await writeFile(path.join(project.rootDir, relativePath), bytes);
      const asset = await server.store.registerExistingAsset(project.id, relativePath, {
        kind, category: kind, name: path.basename(relativePath), durationSec, source: 'uploaded',
        ...(kind === 'audio' ? { role: 'voiceover' as const } : {}),
      });
      return {
        id, type: kind, position: { x, y: kind === 'audio' ? 200 : 0 },
        data: { label: id, nodeType: kind, status: 'completed', outputAssets: [asset], ...(kind === 'audio' ? { audioTrackKind: 'voiceover' } : {}) },
      };
    };

    const inputs: CanvasNode[] = [{
      id: 'script', type: 'script', position: { x: 0, y: 0 },
      data: {
        label: 'Script', nodeType: 'script', status: 'completed',
        scriptShots: [{ id: 'sb', index: 1, title: 'B', scene: 'B', visualPrompt: 'B', durationSec: clips[1], dialogue: 'Caption B', videoNodeId: 'clip-1', audioNodeId: 'B' }],
      },
    }];
    for (const [i, sec] of clips.entries()) {
      const file = path.join(root, `clip-${i}.mp4`);
      await exec('ffmpeg', ['-f', 'lavfi', '-i', `color=c=blue:s=160x90:d=${sec}:r=24`, '-c:v', 'libx264', '-pix_fmt', 'yuv420p', file]);
      inputs.push(await media(`clip-${i}`, 100 * (i + 1), 'video', await readFile(file), sec));
    }
    for (const [i, [id, sec]] of voices.entries()) inputs.push(await media(id, 100 * (i + 1), 'audio', makeToneWav(HZ[id], sec), sec));
    await server.store.updateCanvas(project.id, canvas.id, {
      nodes: [...inputs, { id: 'editor', type: 'editor', position: { x: 900, y: 0 }, data: { label: 'Editor', nodeType: 'editor', status: 'idle', width: 160, height: 90, aspectRatio: '16:9' } }],
      edges: inputs.map(({ id }) => ({ id: `e-${id}`, source: id, target: 'editor' })),
    });

    const { buffer } = await exportProjectZip(server.store, project.id);
    const { project: target } = await server.store.createProject({ name: 'Imported Voiceover Order' });
    const imported = await importCanvasFromZip(server.store, target.id, buffer);
    const stitchAll = canvasSources(imported.nodes, true, imported.edges);
    const requests = {
      editor: { nodeId: imported.nodes.find(node => node.type === 'editor')!.id },
      storyboard: { clipPaths: stitchAll.sources.map(a => a.relativePath), audioPaths: stitchAll.audioAssets.map(a => a.relativePath) },
    };
    for (const [route, body] of Object.entries(requests)) {
      const res = await server.app.request(`/api/projects/${target.id}/canvases/${imported.id}/stitch?wait=1`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ generateSrt: true, resolution: '720p', ...body }),
      });
      const payload = await res.json() as { asset?: AssetRef };
      assert.equal(res.status, 200, JSON.stringify(payload));
      const output = path.join((await server.store.getProject(target.id))!.rootDir, payload.asset!.relativePath);
      const { stdout: srt } = await exec('ffmpeg', ['-v', 'error', '-i', output, '-map', '0:s:0', '-f', 'srt', '-']);
      const { stdout: pcm } = await exec('ffmpeg', ['-v', 'error', '-i', output, '-vn', '-ar', '8000', '-ac', '1', '-f', 's16le', '-'], { encoding: 'buffer' });

      assert.match(srt, new RegExp(`00:00:0${clips[0]},000 --> 00:00:0${clips[0] + clips[1] - 1},850\\r?\\nCaption B`), route);
      for (const [id, sec] of voices) {
        for (const at of [0.05, sec / 2, sec - 0.15]) {
          const others = Object.keys(starts).filter(other => other !== id && toneAudible(pcm, starts[id] + at, HZ[other]));
          assert.ok(toneAudible(pcm, starts[id] + at, HZ[id]), `${route}: ${id} must be audible ${at.toFixed(2)} s after its start at ${starts[id]} s`);
          assert.deepEqual(others, [], `${route}: no recording may overlap ${id}`);
        }
      }
    }
  });
}

test('#940: recordings that fit around synchronized dialogue are never cut, over generated durations and orders', () => {
  let reordered = 0;
  for (const clips of [[2, 4], [3, 4], [2, 2, 3], [4, 1, 2]]) {
    const bounds = clips.reduce((cuts, sec) => [...cuts, cuts.at(-1)! + sec * 1000], [0]);
    const end = bounds.at(-1)!;
    for (let clipIndex = 0; clipIndex < clips.length; clipIndex++) {
      for (const share of [300, 600, 900]) for (const before of [500, 900, 1500, 2100]) {
        for (const later of [600, 1300, 1900, 2800]) {
          const bound: VoiceoverLine = { ms: Math.max(500, clips[clipIndex] * share), clipIndex };
          const after = bounds[clipIndex] + bound.ms;
          if (2 * before > bounds[clipIndex] || after + later > end) continue;
          const [x, y, z]: VoiceoverLine[] = [{ ms: before }, { ms: before }, { ms: later }];
          for (const order of [[bound, z, y, x], [z, bound, y, x], [z, y, x, bound], [y, z, bound, x], [x, y, bound, z]]) {
            const plan = planVoiceovers(order, bounds);
            const label = JSON.stringify({ clips, order });
            assert.deepEqual(new Set(plan.map(([line]) => line)), new Set(order), label);
            assert.ok(plan.every(([line, start]) => start + line.ms <= end + 50), `a recording was cut: ${label}`);
            const narration = plan.map(([line]) => line).filter(line => line !== bound);
            if (narration.some((line, i) => line !== order.filter(other => other !== bound)[i])) reordered++;
          }
        }
      }
    }
  }
  assert.ok(reordered > 10, `expected the generated range to exercise reordering, got ${reordered}`);
});

test('#940: every recording plays in full if some order allows it with the dialogue within its caption', () => {
  const orders = <T>(items: T[]): T[][] => items.length < 2 ? [items]
    : items.flatMap((item, i) => orders(items.toSpliced(i, 1)).map(rest => [item, ...rest]));
  let possible = 0;
  for (const bounds of [[0, 2000, 6000], [0, 3000, 9000], [0, 1000, 4000, 6000]]) {
    const caption = bounds[2] - 150;
    for (let dialogue = 700; dialogue <= 3100; dialogue += 400) for (let narration = 600; narration <= 6000; narration += 300) {
      for (const extra of [undefined, 500, 1100]) {
        const bound: VoiceoverLine = { ms: dialogue, clipIndex: 1 };
        const lines = [bound, { ms: narration }, ...(extra ? [{ ms: extra }] : [])];
        const fits = orders(lines).some(order => {
          let free = 0;
          return order.every(line => {
            const start = line === bound ? Math.max(free, bounds[1]) : free;
            free = start + line.ms;
            return free <= (line === bound ? caption : bounds.at(-1)!);
          });
        });
        if (!fits) continue;
        possible++;
        for (const order of orders(lines)) {
          for (const [line, start] of planVoiceovers(order, bounds)) {
            const label = JSON.stringify({ bounds, order, line, start });
            assert.ok(start + line.ms <= bounds.at(-1)! + 50, `a recording was cut: ${label}`);
            // Narration that the canvas puts before the dialogue may hold it up for longer.
            if (line === bound && order[0] === bound) assert.ok(start >= bounds[1] && start + line.ms <= caption, `dialogue left its caption: ${label}`);
          }
        }
      }
    }
  }
  assert.ok(possible > 100, `expected the generated range to have many such cases, got ${possible}`);
});

test('#940: narration keeps the canvas order if every recording can be heard that way', () => {
  const [z, y, x]: VoiceoverLine[] = [{ ms: 2800 }, { ms: 600 }, { ms: 600 }];
  const bound: VoiceoverLine = { ms: 1200, clipIndex: 1 };
  assert.deepEqual(planVoiceovers([z, bound, y, x], [0, 2000, 6000]), [[z, 0], [bound, 2800], [y, 4000], [x, 4600]]);
});

test('#940: a recording is never dropped to cut less of the others', () => {
  const [s1, s2, s3] = [300, 4000, 700].map(ms => ({ ms, clipIndex: undefined }));
  const bound = { ms: 1600, clipIndex: 1 };
  const plan = planVoiceovers([s1, s2, bound, s3], [0, 2000, 6000]);
  for (const [line, start] of plan) assert.ok(6000 - start >= line.ms * 0.4, `${line.ms} ms recording starts at ${start}`);
});

test('#940: a cancelled export stops probing the remaining clips and recordings', { skip: process.platform === 'win32' }, async t => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'editor-voice-cancel-'));
  const { ffprobe } = await resolveMediaBinaries();
  const log = path.join(root, 'probes.log');
  const wrapper = path.join(root, 'ffprobe');
  await writeFile(wrapper, `#!/bin/sh\necho probe >> "${log}"\nexec "${ffprobe}" "$@"\n`);
  await chmod(wrapper, 0o755);
  const env = t.mock.property(process, 'env');
  env.env = { ...env.env, FFPROBE_PATH: wrapper };
  t.after(() => rm(root, { recursive: true, force: true }));
  const probes = async () => (await readFile(log, 'utf8')).split('\n').filter(Boolean).length;

  const picture = path.join(root, 'still.png');
  await writeFile(picture, makeValidPng(160, 90));
  const clip = path.join(root, 'clip.mp4');
  await exec('ffmpeg', ['-f', 'lavfi', '-i', 'color=c=blue:s=160x90:d=1:r=24', '-c:v', 'libx264', '-pix_fmt', 'yuv420p', clip]);
  const voice = path.join(root, 'voice.wav');
  await writeFile(voice, makeToneWav(400, 0.5));
  const voiceover = { path: voice, role: 'voiceover' as const };
  const tracks = [{ ...voiceover, clipIndex: 1 }, voiceover, voiceover];
  const videos = Array.from({ length: 12 }, () => ({ path: clip }));

  for (const [name, run] of Object.entries({
    'planning clips': (signal: AbortSignal) => orderIndexedVoiceovers(tracks, videos, signal),
    'planning recordings': (signal: AbortSignal) => orderIndexedVoiceovers(tracks, [{ path: picture }, { path: picture }], signal),
    'aligning clips': (signal: AbortSignal) => alignSequentialAudioTracks(videos, tracks, signal),
    'aligning recordings': (signal: AbortSignal) => alignSequentialAudioTracks([{ path: picture }], tracks, signal),
  })) {
    await writeFile(log, '');
    const controller = new AbortController();
    const cancelled = assert.rejects(run(controller.signal), { name: 'AbortError' }, name);
    while (!await probes()) await new Promise(resolve => setTimeout(resolve, 2));
    controller.abort();
    await cancelled;
    assert.ok(await probes() <= 2, `${name}: ${await probes()} probes started`);
  }
});
