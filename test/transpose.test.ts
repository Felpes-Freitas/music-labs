import { test } from 'node:test';
import assert from 'node:assert/strict';
import { Engine, BLOCK } from '../src/core/engine.ts';
import { emptyProject, type Project } from '../src/core/model.ts';
import { applyOps } from '../src/core/ops.ts';
import * as A from '../src/core/actions.ts';
import { detectPitch } from '../src/core/pitch.ts';
import { followsTranspose, looksLikeDrum } from '../src/core/transpose.ts';

const SR = 44100;
function run(eng: Engine, seconds: number) {
  const n = Math.round(SR * seconds);
  const L = new Float32Array(n);
  const bl = new Float32Array(BLOCK), br = new Float32Array(BLOCK);
  for (let f = 0; f < n; f += BLOCK) {
    eng.process(bl, br, BLOCK);
    L.set(bl.subarray(0, Math.min(BLOCK, n - f)), f);
  }
  return L;
}
const midiOf = (x: Float32Array) => detectPitch(x, SR, 40, 3000)!.midi;
function add(p: Project, args: any) {
  const r = A.addChannel(p, { ...args, insert: 'master' });
  applyOps(p, r.ops);
  return (r.result as any).id as string;
}

test('tom geral +3: instrumento toca 3 semitons acima (nota ao vivo e na sequência)', () => {
  const p = emptyProject();
  const ch = add(p, { preset: 'Prisma Init' });
  applyOps(p, A.setProjectProps(p, { transpose: 3 }).ops);
  const eng = new Engine(SR);
  eng.setProject(p);
  eng.liveOn(ch, 60, 0.9);
  assert.ok(Math.abs(midiOf(run(eng, 1).subarray(4410)) - 63) < 0.08);
  eng.liveOff(ch, 60);
  // a nota gravada no pattern não muda
  applyOps(p, A.addNotes(p, { pattern: p.patterns[0].id, channel: ch, notes: [{ key: 60, start: 0, length: 4 }] } as any).ops);
  assert.equal(p.patterns[0].notes[ch][0].key, 60);
  const e2 = new Engine(SR);
  e2.setProject(p);
  e2.play('pattern', p.patterns[0].id, 0);
  assert.ok(Math.abs(midiOf(run(e2, 1).subarray(4410)) - 63) < 0.08);
});

test('tom geral com cents: +2,5 vira +2 nas teclas e +50 cents de afinação', () => {
  const p = emptyProject();
  const ch = add(p, { preset: 'Prisma Init' });
  applyOps(p, A.setProjectProps(p, { transpose: 2.5 }).ops);
  const eng = new Engine(SR);
  eng.setProject(p);
  eng.liveOn(ch, 60, 0.9);
  assert.ok(Math.abs(midiOf(run(eng, 1).subarray(4410)) - 62.5) < 0.08);
});

test('bateria, Soundpad e percussão ignoram o tom geral; o canal pode mudar isso', () => {
  const p = emptyProject();
  const kick = add(p, { type: 'drum' });
  const pads = add(p, { type: 'pads' });
  const synth = add(p, { type: 'synth' });
  const ch = (id: string) => p.channels.find((c) => c.id === id)!;
  assert.equal(followsTranspose(ch(kick)), false);
  assert.equal(followsTranspose(ch(pads)), false);
  assert.equal(followsTranspose(ch(synth)), true);
  applyOps(p, A.updateChannel(p, { channel: kick, ignoreTranspose: false }).ops);
  assert.equal(followsTranspose(ch(kick)), true);
  applyOps(p, A.updateChannel(p, { channel: kick, ignoreTranspose: null }).ops);
  assert.equal(followsTranspose(ch(kick)), false);
  assert.ok(looksLikeDrum('/x/Drums/Kick 01.wav'));
  assert.ok(looksLikeDrum('/pack/snare_tight.wav'));
  assert.ok(looksLikeDrum('/pack/HH closed.wav'));
  assert.ok(!looksLikeDrum('/x/Keys/Rhodes C4.wav'));
  assert.ok(!looksLikeDrum('/x/Bottom bass.wav'));
});

test('tom geral num canal de áudio: o clipe muda de tom e mantém a duração', () => {
  const p = emptyProject();
  p.bpm = 120;
  // áudio: A3 (220 Hz) por 1 s
  const len = SR;
  const s = new Float32Array(len);
  for (let i = 0; i < len; i++) s[i] = 0.5 * Math.sin((2 * Math.PI * 220 * i) / SR);
  applyOps(p, A.addAudioClip(p, { sample: 'mem:a', bar: 1, beat: 0, track: 1, lengthSec: 1 } as any).ops);
  // canal de áudio do clipe (como o completeOps faria)
  const id = 'cAudio';
  p.channels.push({ id, name: 'Voz', color: '#fff', type: 'audio', params: { sample: 'mem:a' }, volume: 1, pan: 0, pitch: 0, mute: false, insert: 0, effects: [] });
  p.clips[0].channel = id;
  p.transpose = 5;
  const eng = new Engine(SR);
  eng.setSample('mem:a', { sr: SR, ch: [s] } as any);
  eng.setProject(p);
  eng.play('song', null, 0);
  const out = run(eng, 1.3);
  const m = midiOf(out.subarray(8000, 30000));
  assert.ok(Math.abs(m - (57 + 5)) < 0.15, `soou ${m.toFixed(2)}`);
  // duração: continua ~1 s (o shifter só atrasa uns ms)
  let end = 0;
  for (let i = out.length - 1; i >= 0; i--) if (Math.abs(out[i]) > 0.02) { end = i / SR; break; }
  assert.ok(end > 0.95 && end < 1.1, `acabou em ${end.toFixed(3)} s`);
});
