import { test } from 'node:test';
import assert from 'node:assert/strict';
import { emptyProject } from '../src/core/model.ts';
import { applyOps } from '../src/core/ops.ts';
import * as A from '../src/core/actions.ts';
import { Engine, BLOCK } from '../src/core/engine.ts';

function run(p: any, r: { ops: any[]; result?: any }) { applyOps(p, r.ops); return r.result; }
const SR = 48000;

/** Projeto com limiter no master (ele travava em NaN e deixava tudo mudo). */
function setup() {
  const p = emptyProject('NaN');
  const bass = run(p, A.addChannel(p, { preset: 'Sub Bass' })).id;
  const ins = p.channels.find((c) => c.id === bass)!.insert;
  const eq = run(p, A.addEffect(p, { insert: ins, type: 'eq' })).id;
  run(p, A.addEffect(p, { insert: 0, type: 'limiter' }));
  const e: any = new Engine(SR);
  e.setProject(p);
  e.liveOn(bass, 45, 0.9, null);
  return { p, e, bass, ins, eq };
}
function rms(e: any, blocks: number) {
  const L = new Float32Array(BLOCK), R = new Float32Array(BLOCK);
  let s = 0;
  for (let b = 0; b < blocks; b++) {
    e.process(L, R, BLOCK);
    for (let i = 0; i < BLOCK; i++) s += Number.isFinite(L[i]) ? L[i] * L[i] : 1e9;
  }
  return Math.sqrt(s / blocks / BLOCK);
}

test('um NaN num efeito não deixa a música muda: o bloco é zerado e o efeito recriado', () => {
  const { e, ins, eq } = setup();
  const before = rms(e, 100);
  assert.ok(before > 0.01);
  const rec = e.inserts[ins].fx.get(eq);
  const orig = rec.fx.process.bind(rec.fx);
  rec.fx.process = (L: Float32Array, R: Float32Array, n: number, c: any) => { orig(L, R, n, c); L[5] = NaN; };
  rms(e, 1);
  const faults = e.status().faults ?? [];
  assert.ok(faults.some((f: string) => f.includes('eq')), JSON.stringify(faults));
  const after = rms(e, 100);
  assert.ok(after > before * 0.5 && after < 1e3, `depois ${after} × antes ${before}`);
});

test('um NaN do instrumento também é recuperado (vozes cortadas, o resto segue)', () => {
  const { e, bass } = setup();
  rms(e, 50);
  const st = e.channels.get(bass);
  const orig = st.inst.render.bind(st.inst);
  let once = true;
  st.inst.render = (L: Float32Array, R: Float32Array, a: number, b: number) => { orig(L, R, a, b); if (once) { L[3] = Infinity; once = false; } };
  rms(e, 1);
  assert.ok((e.status().faults ?? []).some((f: string) => f.startsWith('canal')));
  // o limiter do master não travou: uma nota nova soa
  e.liveOn(bass, 45, 0.9, null);
  assert.ok(rms(e, 100) > 0.01);
});
