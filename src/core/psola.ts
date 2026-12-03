// Mudança de altura sem mudar a duração (TD-PSOLA), para áudio monofônico.
// Cada período da onda é recortado em volta de um pico e recolocado com outro
// espaçamento: períodos mais próximos = som mais agudo, sem acelerar o áudio.
// Trechos sem altura (silêncio, consoantes) passam sem alteração.
//
// Cuidados para não soar robótico:
// - as marcas (um pico por ciclo) são procuradas num passa-baixa de fase zero, onde a
//   fundamental domina; no sinal cru a marca pula entre picos de formante e o ciclo "treme";
// - as marcas de síntese andam pelo espaçamento REAL entre as marcas de análise (dividido
//   pela razão), não pelo período estimado: a micro-variação natural de cada ciclo
//   continua lá, e sem deslocamento a saída é idêntica à entrada;
// - cada grão vai da marca anterior à seguinte (Hann assimétrico), o que soma 1 sem lacunas;
// - altura e deslocamento são interpolados entre os quadros do rastreamento.

import type { PitchTrack } from './pitchtrack.js';

/**
 * shift[f] = semitons a deslocar em cada quadro do rastreamento (0 = sem mudança).
 * Devolve canais novos do mesmo tamanho.
 */
export function shiftPitch(ch: Float32Array[], track: PitchTrack, shift: Float32Array): Float32Array[] {
  const { sr, hop } = track;
  const n = ch[0].length;
  const mono = new Float32Array(n);
  for (const c of ch) for (let i = 0; i < n; i++) mono[i] += c[i] / ch.length;
  const frames = track.midi.length;
  // valor no sample i, interpolado entre os quadros (o quadro f é centrado em f·hop)
  const lerp = (arr: Float32Array, i: number) => {
    const p = i / hop, f = Math.floor(p), t = p - f;
    const a = arr[Math.max(0, Math.min(frames - 1, f))], b = arr[Math.max(0, Math.min(frames - 1, f + 1))];
    if (Number.isNaN(a)) return t > 0.5 ? b : a;
    if (Number.isNaN(b)) return t < 0.5 ? a : b;
    return a + (b - a) * t;
  };
  const periodAt = (i: number) => {
    const m = lerp(track.midi, i);
    return Number.isNaN(m) ? 0 : sr / (440 * Math.pow(2, (m - 69) / 12));
  };
  // período "de trabalho" em trechos sem altura: grãos de ~5 ms passam inalterados
  const flat = Math.round(sr * 0.005);

  // passa-baixa de fase zero (Butterworth 2 polos, ida e volta) só para achar as marcas
  const lp = new Float32Array(n);
  {
    const w = Math.tan((Math.PI * 900) / sr), k = Math.SQRT2, a0 = 1 + k * w + w * w;
    const b0 = (w * w) / a0, b1 = 2 * b0, a1 = (2 * (w * w - 1)) / a0, a2 = (1 - k * w + w * w) / a0;
    const run = (src: Float32Array, dst: Float32Array, rev: boolean) => {
      let x1 = 0, x2 = 0, y1 = 0, y2 = 0;
      for (let j = 0; j < n; j++) {
        const i = rev ? n - 1 - j : j, x = src[i];
        const y = b0 * x + b1 * x1 + b0 * x2 - a1 * y1 - a2 * y2;
        x2 = x1; x1 = x; y2 = y1; y1 = y;
        dst[i] = y;
      }
    };
    const tmp = new Float32Array(n);
    run(mono, tmp, false);
    run(tmp, lp, true);
  }

  // marcas de análise: um pico por ciclo, perto da previsão (marca anterior + período)
  const marks: number[] = [];
  let i = 0;
  while (i < n) {
    const T = periodAt(i);
    if (!T) {
      marks.push(i);
      i += flat;
      continue;
    }
    let amp = 1e-9;
    for (let j = Math.max(0, Math.round(i - T / 2)); j < Math.min(n, Math.round(i + T / 2)); j++) amp = Math.max(amp, Math.abs(lp[j]));
    const prev = marks.length ? marks[marks.length - 1] : -1;
    const lo = Math.max(prev + 1, Math.round(i - T * 0.3)), hi = Math.min(n - 1, Math.round(i + T * 0.3));
    // sempre o pico positivo, com leve preferência pela posição prevista (evita saltos)
    let best = Math.max(lo, Math.min(hi, i)), bv = -Infinity;
    for (let k = lo; k <= hi; k++) {
      const d = (k - i) / T;
      const v = lp[k] - 0.5 * d * d * amp;
      if (v > bv) (bv = v), (best = k);
    }
    marks.push(best);
    i = best + Math.max(8, Math.round(T));
  }

  const out = ch.map(() => new Float32Array(n));
  const norm = new Float32Array(n);
  const gapAfter = (m: number) => (m + 1 < marks.length ? marks[m + 1] - marks[m] : marks[m] - (marks[m - 1] ?? marks[m] - flat));
  // marcas de síntese: cada uma usa a marca de análise mais próxima no tempo
  let ts = marks[0] ?? 0, mi = 0;
  while (ts < n && marks.length) {
    while (mi + 1 < marks.length && Math.abs(marks[mi + 1] - ts) <= Math.abs(marks[mi] - ts)) mi++;
    const a = marks[mi];
    const voiced = periodAt(a) > 0;
    const ratio = voiced ? Math.pow(2, lerp(shift, a) / 12) : 1;
    // ao baixar o tom os grãos ficam mais espaçados: alonga a janela para não abrir buracos
    const ext = Math.max(1, 1 / ratio);
    const G = Math.max(1, gapAfter(mi));
    const L = Math.max(1, Math.round((a - (marks[mi - 1] ?? a - G)) * ext)), R = Math.max(1, Math.round(G * ext));
    const d0 = Math.round(ts);
    for (let k = -L; k < R; k++) {
      const src = a + k, dst = d0 + k;
      if (src < 0 || src >= n || dst < 0 || dst >= n) continue;
      const w = 0.5 + 0.5 * Math.cos((Math.PI * k) / (k < 0 ? L : R));
      for (let c = 0; c < ch.length; c++) out[c][dst] += ch[c][src] * w;
      norm[dst] += w;
    }
    ts += G / ratio;
  }
  // normaliza a soma das janelas (evita variação de volume quando o espaçamento muda)
  for (let k = 0; k < n; k++) {
    const g = norm[k] > 1e-3 ? 1 / Math.max(norm[k], 0.5) : 0;
    for (let c = 0; c < ch.length; c++) out[c][k] *= g;
  }
  return out;
}
