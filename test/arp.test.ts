import { test } from 'node:test';
import assert from 'node:assert/strict';
import { Engine, BLOCK } from '../src/core/engine.ts';
import { emptyProject, PPQ } from '../src/core/model.ts';
import { applyOps } from '../src/core/ops.ts';
import * as A from '../src/core/actions.ts';
import { arpSequence, Arpeggiator, arpSettings } from '../src/core/arp.ts';

test('sequências do arpejo: para cima, para baixo, ping-pong, oitavas', () => {
  const c = [60, 64, 67];
  assert.deepEqual(arpSequence(c, 'up', 1), [60, 64, 67]);
  assert.deepEqual(arpSequence(c, 'up', 2), [60, 64, 67, 72, 76, 79]);
  assert.deepEqual(arpSequence(c, 'down', 2), [79, 76, 72, 67, 64, 60], 'começa na oitava de cima');
  assert.deepEqual(arpSequence(c, 'pingpong', 1), [60, 64, 67, 64]);
  assert.deepEqual(arpSequence(c, 'pingpong2', 1), [60, 64, 67, 67, 64, 60]);
  assert.deepEqual(arpSequence([60, 67], 'up', 1), [60, 67], 'duas notas: alterna entre elas');
  assert.deepEqual(arpSequence([67, 60, 60], 'up', 1), [60, 67], 'ordena e tira repetidas');
});

/** Teclas que o arpejador manda tocar, com o tick de cada uma. */
function run(a: Arpeggiator, s = arpSettings({ on: true, rate: 4 }), blocks: number, tps: number, input: (b: number) => any[] = () => [], transport: (b: number) => number | null = () => null) {
  const out: { tick: number; key: number }[] = [];
  for (let b = 0; b < blocks; b++) {
    for (const x of a.process(s, input(b), BLOCK, tps, transport(b))) out.push({ tick: Math.round((b * BLOCK + x.frame) * tps), key: x.key });
  }
  return out;
}

test('ao vivo (parado): acorde segurado arpeja em semicolcheias a partir da hora em que se aperta', () => {
  const sr = 48000, bpm = 120;
  const tps = (bpm * PPQ) / (60 * sr);
  const a = new Arpeggiator();
  a.press(60, 0.8, null);
  a.press(64, 0.8, null);
  a.press(67, 0.8, null);
  const out = run(a, arpSettings({ on: true, rate: 4 }), Math.ceil((PPQ * 2) / tps / BLOCK), tps);
  assert.deepEqual(out.slice(0, 8).map((x) => x.key), [60, 64, 67, 60, 64, 67, 60, 64]);
  assert.equal(out[0].tick, 0, 'a primeira nota sai na hora');
  const steps = out.slice(1, 6).map((x, i) => x.tick - out[i].tick);
  for (const d of steps) assert.ok(Math.abs(d - PPQ / 4) <= 1, `passo de ${d} ticks`);
  a.release(64);
  a.release(60);
  a.release(67);
  assert.equal(run(a, undefined, 4, tps).length, 0, 'soltou: para');
});

test('engine: acorde do pattern com o arpejador ligado vira notas separadas no tempo', () => {
  const p = emptyProject();
  p.bpm = 120;
  const r = A.addChannel(p, { preset: 'Prisma Init', insert: 'master' });
  applyOps(p, r.ops);
  const ch = (r.result as any).id;
  applyOps(p, A.updateChannel(p, { channel: ch, arp: { on: true, rate: 2, mode: 'down' } }).ops);
  assert.equal(p.channels[0].arp?.on, true);
  applyOps(p, A.addNotes(p, { pattern: p.patterns[0].id, channel: ch, notes: [60, 64, 67].map((k) => ({ key: k, start: 0, length: 4 })) } as any).ops);
  const eng = new Engine(48000);
  eng.setProject(p);
  // espia as notas que chegam ao instrumento
  const st = (eng as any).channels.get(ch);
  const got: { key: number; t: number }[] = [];
  const orig = st.inst.noteOn.bind(st.inst);
  let frames = 0;
  st.inst.noteOn = (n: any) => (got.push({ key: n.key, t: frames }), orig(n));
  eng.play('pattern', p.patterns[0].id, 0);
  const L = new Float32Array(BLOCK), R = new Float32Array(BLOCK);
  for (let i = 0; i < Math.ceil(48000 * 2 / BLOCK); i++) {
    eng.process(L, R, BLOCK);
    frames += BLOCK;
  }
  // 2 s a 120 BPM = 4 tempos, colcheias = 8 notas: 67 64 60 67 64 60 67 64
  assert.deepEqual(got.slice(0, 8).map((x) => x.key), [67, 64, 60, 67, 64, 60, 67, 64]);
  // desligar: o acorde toca junto
  applyOps(p, A.updateChannel(p, { channel: ch, arp: { on: false } }).ops);
  assert.equal(p.channels[0].arp?.mode, 'down', 'desligar mantém os ajustes');
});

test('engine ao vivo: acorde no teclado com o arpejador ligado arpeja enquanto segura e para ao soltar', () => {
  const p = emptyProject();
  p.bpm = 120;
  const r = A.addChannel(p, { preset: 'Prisma Init', insert: 'master' });
  applyOps(p, r.ops);
  const ch = (r.result as any).id;
  applyOps(p, A.updateChannel(p, { channel: ch, arp: { on: true, rate: 4, octaves: 2 } }).ops);
  const eng = new Engine(48000);
  eng.setProject(p);
  const st = (eng as any).channels.get(ch);
  const got: number[] = [];
  const orig = st.inst.noteOn.bind(st.inst);
  st.inst.noteOn = (n: any) => (got.push(n.key), orig(n));
  for (const k of [60, 64, 67]) eng.liveOn(ch, k, 0.8);
  const L = new Float32Array(BLOCK), R = new Float32Array(BLOCK);
  const blocks = (s: number) => {
    for (let i = 0; i < Math.ceil((48000 * s) / BLOCK); i++) eng.process(L, R, BLOCK);
  };
  blocks(1); // 1 s a 120 BPM = 2 tempos = 8 semicolcheias
  assert.deepEqual(got.slice(0, 8), [60, 64, 67, 72, 76, 79, 60, 64]);
  for (const k of [60, 64, 67]) eng.liveOff(ch, k);
  const n = got.length;
  blocks(0.5);
  assert.equal(got.length, n, 'soltou o acorde: o arpejo para');
});
