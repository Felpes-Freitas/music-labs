import { test } from 'node:test';
import assert from 'node:assert/strict';
import { Biquad, Svf } from '../src/core/dsp.ts';
import { createEffect } from '../src/core/effects.ts';

// Filtros decaindo no silêncio chegavam a ~1e-308 (desnormais): a CPU fica até 100× mais
// lenta e a engine deixava de dar conta em tempo real (o som do app morria no "summer feels").
test('filtros não ficam com estado desnormal no silêncio', () => {
  const sr = 48000;
  const b = new Biquad();
  b.setup('lowshelf', 100, sr, 0.707, 6);
  const s = new Svf(sr);
  s.set(200, 0.5);
  b.process(1);
  s.process(1, 0);
  for (let i = 0; i < sr * 20; i++) {
    b.process(0);
    s.process(0, 0);
  }
  const st = [(b as any).z1, (b as any).z2, (s as any).ic1, (s as any).ic2];
  // desnormal em double: 0 < |v| < 2.2e-308 (o truque deixa no máximo restos ~1e-35, normais e inaudíveis)
  assert.ok(st.every((v) => v === 0 || (Math.abs(v) > 1e-300 && Math.abs(v) < 1e-30)), `estado: ${st}`);
});

test('EQ e reverb param de gastar CPU com desnormais depois do som', () => {
  const sr = 48000, n = 128;
  for (const type of ['eq', 'reverb', 'compressor'] as const) {
    const fx: any = createEffect(sr, type, type === 'eq' ? { lowGain: 6, m1Gain: -3 } : {});
    const L = new Float32Array(n), R = new Float32Array(n);
    L[0] = R[0] = 1;
    fx.process(L, R, n, { sr, bpm: 120, beat: 0, insertBus: () => undefined });
    let tiny = 0;
    const states = () => JSON.stringify(fx, (_k, v) => (typeof v === 'number' && v !== 0 && Math.abs(v) < 1e-300 ? 'DESNORMAL' : v));
    for (let b = 0; b < (sr * 30) / n; b++) {
      L.fill(0);
      R.fill(0);
      fx.process(L, R, n, { sr, bpm: 120, beat: 0, insertBus: () => undefined });
    }
    for (let i = 0; i < n; i++) if (L[i] !== 0 && Math.abs(L[i]) < 1.2e-38) tiny++; // desnormal em float32
    assert.equal(tiny, 0, `${type}: ${tiny} amostras desnormais na saída`);
    assert.ok(!states().includes('DESNORMAL'), `${type}: estado interno desnormal`);
  }
});
