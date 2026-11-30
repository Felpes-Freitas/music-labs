// Ferramentas como canais do rack: Amp/Melodify/Stitcher livres ou ligados ao que gravaram,
// excluir a gravação volta a deixar livre, e a sessão antiga do Stitcher vira canal.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { emptyProject, PPQ, type Project } from '../src/core/model.ts';
import { applyOps, ins, set } from '../src/core/ops.ts';
import { completeAll } from '../src/core/audiochan.ts';
import { addToolChannel, clearToolChannel, linkToolAudio, mainAudio, toolLinked, toolOf } from '../src/core/toolchan.ts';

const settle = (p: Project) => completeAll(p, applyOps).project;
const run = (p: Project, r: { ops: any[]; result?: any }) => [settle(applyOps(p, r.ops)), r.result] as const;
const clip = (id: string, sample: string, channel?: string) => ({ id, kind: 'audio', track: 0, pos: 0, len: PPQ * 8, patternId: '', offset: 0, sample, startSec: 0, ...(channel ? { channel } : {}) });

test('amp no rack: livre → grava (ligado) → excluir gravação → livre de novo', () => {
  let p = emptyProject();
  let r: any;
  [p, r] = run(p, addToolChannel(p, { tool: 'amp' }));
  const ch = () => p.channels.find((c) => c.id === r.id)!;
  assert.equal(ch().name, 'Amp 1');
  assert.equal(toolOf(ch()), 'amp');
  assert.equal(ch().type, 'audio');
  assert.ok(!toolLinked(p, ch()), 'começa livre');
  assert.equal(completeAll(p, applyOps).ops.length, 0, 'canal livre (sem sample) é estável');
  // gravação: o áudio e o clipe ficam no próprio canal (como finishRecording faz)
  p = settle(applyOps(p, [
    set(['channels', r.id, 'params', 'sample'], '/take1.wav'),
    set(['channels', r.id, 'amp'], { chain: [], outGainDb: 0, sig: 'x' }),
    ins(['audios'], { id: 'au1', name: 'Amp 1', path: '/take1.wav', original: '/take1.wav', raw: '/raw1.wav', channel: r.id }),
    ins(['clips'], clip('k1', '/take1.wav')),
  ]));
  assert.equal(p.channels.length, 1, 'não cria canal de áudio a mais no rack');
  assert.equal(p.clips[0].channel, r.id);
  assert.ok(toolLinked(p, ch()));
  assert.equal(mainAudio(p, ch())!.id, 'au1');
  // excluir a gravação
  let res: any;
  [p, res] = run(p, clearToolChannel(p, { channel: r.id }));
  assert.deepEqual([res.audios, res.clips], [1, 1]);
  assert.equal(p.clips.length, 0);
  assert.equal(p.audios!.length, 0);
  assert.equal(ch().params.sample, '');
  assert.equal(ch().amp!.sig, undefined, 'os pedais ficam, a versão processada não');
  assert.ok(!toolLinked(p, ch()), 'livre para gravar de novo');
});

test('gravação antiga do amp (canal com amp, sem tool) conta como amp e vira amp ao excluir', () => {
  let p = emptyProject();
  p = settle(applyOps(p, [ins(['audios'], { id: 'au1', name: 'Guitarra 1', path: '/g.wav', original: '/g.wav' }), ins(['clips'], clip('k1', '/g.wav'))]));
  const id = p.channels[0].id;
  p = applyOps(p, [set(['channels', id, 'amp'], { chain: [], outGainDb: 0 })]);
  assert.equal(toolOf(p.channels[0]), 'amp');
  [p] = run(p, clearToolChannel(p, { channel: id }));
  assert.equal(p.channels[0].tool, 'amp');
  assert.equal(p.clips.length, 0);
});

test('Melodify: ligar um áudio que tinha canal próprio leva os clipes e apaga o canal vazio', () => {
  let p = emptyProject();
  p = settle(applyOps(p, [ins(['audios'], { id: 'au1', name: 'Voz', path: '/v.wav', original: '/v.wav' }), ins(['clips'], clip('k1', '/v.wav'))]));
  let r: any;
  [p, r] = run(p, addToolChannel(p, { tool: 'tune' }));
  [p] = run(p, linkToolAudio(p, { channel: r.id, audio: 'au1' }));
  assert.equal(p.channels.length, 1, 'o canal de áudio solto saiu');
  assert.equal(p.channels[0].id, r.id);
  assert.equal(p.clips[0].channel, r.id);
  assert.equal(p.channels[0].params.sample, '/v.wav');
  assert.ok(toolLinked(p, p.channels[0]));
});

test('sessão do Stitcher de versão antiga vira um canal Stitcher', () => {
  let p = emptyProject();
  p = settle(applyOps(p, [ins(['audios'], { id: 'au1', name: 'Take 1', path: '/t1.wav', original: '/t1.wav' })]));
  p = applyOps(p, [set(['stitch'], { ids: ['au1'], key: null, tune: true, segments: [] })]);
  p = settle(p);
  const st = p.channels.find((c) => toolOf(c) === 'stitch')!;
  assert.ok(st, 'canal criado');
  assert.deepEqual(st.stitch!.ids, ['au1']);
  assert.equal(p.stitch, undefined);
  assert.ok(toolLinked(p, st));
  [p] = run(p, clearToolChannel(p, { channel: st.id }));
  const st2 = p.channels.find((c) => c.id === st.id)!;
  assert.equal(st2.stitch, null);
  assert.ok(!toolLinked(p, st2));
});
