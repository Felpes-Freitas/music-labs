import { test } from 'node:test';
import assert from 'node:assert/strict';
import { emptyProject } from '../src/core/model.ts';
import { applyOps } from '../src/core/ops.ts';
import * as A from '../src/core/actions.ts';
import * as K from '../src/core/controllers.ts';
import { Engine, BLOCK } from '../src/core/engine.ts';

function run(p: any, r: { ops: any[]; result?: any }) { applyOps(p, r.ops); return r.result; }
const SR = 48000;

/** Energia (média dos quadrados) da saída em blocos, com a entrada ao vivo dada por bloco. */
function blocks(e: Engine, count: number, live?: (b: number) => number) {
  const L = new Float32Array(BLOCK), R = new Float32Array(BLOCK);
  const out: number[] = [];
  for (let b = 0; b < count; b++) {
    let input: Float32Array[] | undefined;
    if (live) {
      const a = live(b), x = new Float32Array(BLOCK);
      for (let i = 0; i < BLOCK; i++) x[i] = a * Math.sin((2 * Math.PI * 220 * (b * BLOCK + i)) / SR);
      input = [x, x];
    }
    e.process(L, R, BLOCK, false, input);
    let ss = 0;
    for (let i = 0; i < BLOCK; i++) ss += L[i] * L[i];
    out.push(ss / BLOCK);
  }
  return out;
}

function setup() {
  const p = emptyProject('Controlador');
  const pad = run(p, A.addChannel(p, { preset: 'Sub Bass' })).id;
  const ins = p.channels.find((c) => c.id === pad)!.insert;
  return { p, pad, ins };
}

test('a entrada ao vivo (voz) abaixa o volume de outro insert em tempo real', () => {
  const { p, pad, ins } = setup();
  const voice = 10;
  const fx = run(p, A.addEffect(p, { insert: voice, type: 'follower', params: { input: 'Entrada ao vivo', release: 50 } })).id;
  const target = A.autoTarget(p, { insert: ins, param: 'volume' });
  run(p, K.linkController(p, { source: fx, target, depth: -0.8 }));
  const e = new Engine(SR);
  e.setProject(p);
  e.liveOn(pad, 48, 0.9, null);
  // (os instrumentos têm fase aleatória: compara trechos longos da mesma engine)
  const avg = (a: number[]) => Math.sqrt(a.reduce((s, x) => s + x, 0) / a.length); // RMS
  const quiet = avg(blocks(e, 300, () => 0).slice(-150));
  const loud = avg(blocks(e, 300, () => 0.5).slice(-150));
  const back = avg(blocks(e, 600, () => 0).slice(-150));
  assert.ok(e.status().ctl?.[fx] !== undefined, 'status traz o nível do controlador');
  assert.ok(loud < quiet * 0.3, `com voz ${loud.toFixed(3)} × sem ${quiet.toFixed(3)}`);
  assert.ok(back > quiet * 0.7, `volta depois que a voz para: ${back.toFixed(3)} × ${quiet.toFixed(3)}`);
});

test('controlador num insert move o knob de um efeito (graves do EQ) e some ao remover', () => {
  const { p, ins } = setup();
  const eq = run(p, A.addEffect(p, { insert: ins, type: 'eq' })).id;
  const fx = run(p, A.addEffect(p, { insert: 5, type: 'follower' })).id;
  const t = A.autoTarget(p, { insert: ins, effect: eq, param: 'lowGain' });
  const r = run(p, K.linkController(p, { source: '5', target: t }));
  assert.equal(p.links!.length, 1);
  assert.equal(p.links![0].depth, -0.5);
  // de novo no mesmo knob: ajusta, não duplica
  run(p, K.linkController(p, { source: fx, target: t, depth: -1 }));
  assert.equal(p.links!.length, 1);
  assert.equal(p.links![0].depth, -1);
  assert.ok(r.link);
  const list = run(p, K.controller(p, { action: 'list' }));
  assert.equal(list.links[0].controller, p.mixer[5].name);
  run(p, A.removeEffect(p, { insert: 5, effect: fx }));
  assert.equal(p.links!.length, 0, 'remover o Controlador apaga as ligações');
});

test('sem som o controlador deixa o knob no valor de repouso', () => {
  const { p, ins } = setup();
  const fx = run(p, A.addEffect(p, { insert: 7, type: 'follower' })).id;
  run(p, K.linkController(p, { source: fx, target: A.autoTarget(p, { insert: ins, param: 'volume' }), depth: -1 }));
  const e = new Engine(SR);
  e.setProject(p);
  blocks(e, 20);
  assert.equal(e.status().ctl?.[fx], 0);
});
