// Efeitos de insert. Processam o buffer estéreo no lugar.

import type { EffectType, Params } from './model.js';
import { Biquad, DN, DelayLine, OnePole, Svf, TAU, clamp, dbToGain } from './dsp.js';
import { EFFECTS, defaults } from './registry.js';

export interface FxContext {
  sr: number;
  bpm: number;
  /** Buffers pré-fader dos inserts (para sidechain). */
  insertBus: (index: number) => [Float32Array, Float32Array] | undefined;
  /** Posição da transporte em semínimas (para LFOs sincronizados). */
  beat: number;
  /** Entrada de áudio ao vivo (microfone), quando aberta; usada pelo Controlador. */
  liveIn?: [Float32Array, Float32Array];
}

const num = (p: Params, k: string, d = 0) => (typeof p[k] === 'number' ? (p[k] as number) : d);
const str = (p: Params, k: string, d = '') => (typeof p[k] === 'string' ? (p[k] as string) : d);

export abstract class Fx {
  p: Params;
  constructor(protected sr: number, public type: EffectType, params: Params) {
    this.p = { ...defaults(EFFECTS[type].params), ...params };
  }
  setParams(params: Params) {
    this.p = { ...defaults(EFFECTS[this.type].params), ...params };
    this.update();
  }
  protected update() {}
  abstract process(L: Float32Array, R: Float32Array, n: number, ctx: FxContext): void;
  /** Redução de ganho atual em dB (para medidores de compressor/limiter). */
  gr = 0;
}

/** Duração de uma figura rítmica ("1/8D", "1/4T") em semínimas. */
export function noteValueBeats(v: string): number {
  const m = /^1\/(\d+)([DT]?)$/.exec(v);
  if (!m) return 1;
  let beats = 4 / Number(m[1]);
  if (m[2] === 'D') beats *= 1.5;
  if (m[2] === 'T') beats *= 2 / 3;
  return beats;
}

class Eq extends Fx {
  private bands: Biquad[][] = [];
  protected update() {
    const p = this.p;
    const mk = () => [new Biquad(), new Biquad(), new Biquad(), new Biquad(), new Biquad()];
    if (this.bands.length === 0) this.bands = [mk(), mk()];
    for (const b of this.bands) {
      b[0].setup('highpass', num(p, 'hpf', 10), this.sr, 0.707);
      b[1].setup('lowshelf', num(p, 'lowFreq', 100), this.sr, 0.707, num(p, 'lowGain'));
      b[2].setup('peak', num(p, 'm1Freq', 500), this.sr, num(p, 'm1Q', 1), num(p, 'm1Gain'));
      b[3].setup('peak', num(p, 'm2Freq', 3000), this.sr, num(p, 'm2Q', 1), num(p, 'm2Gain'));
      b[4].setup('highshelf', num(p, 'highFreq', 8000), this.sr, 0.707, num(p, 'highGain'));
    }
  }
  process(L: Float32Array, R: Float32Array, n: number) {
    const useHp = num(this.p, 'hpf', 10) > 12;
    const [bl, br] = this.bands;
    for (let i = 0; i < n; i++) {
      let l = L[i], r = R[i];
      if (useHp) {
        l = bl[0].process(l);
        r = br[0].process(r);
      }
      for (let k = 1; k < 5; k++) {
        l = bl[k].process(l);
        r = br[k].process(r);
      }
      L[i] = l;
      R[i] = r;
    }
  }
}

class FilterFx extends Fx {
  private f = [new Svf(this.sr), new Svf(this.sr)];
  process(L: Float32Array, R: Float32Array, n: number, ctx: FxContext) {
    const mode = { lowpass: 0, highpass: 1, bandpass: 2 }[str(this.p, 'mode', 'lowpass')] ?? 0;
    const cutoff = num(this.p, 'cutoff', 2000);
    const res = num(this.p, 'res', 0.3);
    const depth = num(this.p, 'lfoDepth');
    const period = noteValueBeats(str(this.p, 'lfoSync', '1/4'));
    const beatsPerSample = ctx.bpm / 60 / this.sr;
    for (let i = 0; i < n; i++) {
      if ((i & 15) === 0) {
        const ph = ((ctx.beat + i * beatsPerSample) / period) % 1;
        const lfo = depth > 0 ? (0.5 - 0.5 * Math.cos(TAU * ph)) * depth : 0;
        const c = cutoff * Math.pow(2, -lfo * 6);
        this.f[0].set(c, res);
        this.f[1].set(c, res);
      }
      L[i] = this.f[0].process(L[i], mode);
      R[i] = this.f[1].process(R[i], mode);
    }
  }
}

class Compressor extends Fx {
  private env = 0;
  process(L: Float32Array, R: Float32Array, n: number, ctx: FxContext) {
    const thr = num(this.p, 'threshold', -18);
    const ratio = num(this.p, 'ratio', 4);
    const knee = num(this.p, 'knee', 6);
    const makeup = dbToGain(num(this.p, 'makeup'));
    const att = Math.exp(-1 / (num(this.p, 'attack', 10) * 0.001 * this.sr));
    const rel = Math.exp(-1 / (num(this.p, 'release', 120) * 0.001 * this.sr));
    const sc = Math.round(num(this.p, 'sidechain', -1));
    const key = sc >= 0 ? ctx.insertBus(sc) : undefined;
    let maxGr = 0;
    for (let i = 0; i < n; i++) {
      const kl = key ? key[0][i] : L[i];
      const kr = key ? key[1][i] : R[i];
      const x = Math.max(Math.abs(kl), Math.abs(kr));
      const c = x > this.env ? att : rel;
      this.env = x + (this.env - x) * c + DN - DN;
      const db = 20 * Math.log10(this.env + 1e-9);
      let over = db - thr;
      let gr: number;
      if (over <= -knee / 2) gr = 0;
      else if (over >= knee / 2) gr = over - over / ratio;
      else {
        over += knee / 2;
        gr = ((1 - 1 / ratio) * over * over) / (2 * Math.max(knee, 1e-6));
      }
      if (gr > maxGr) maxGr = gr;
      const g = dbToGain(-gr) * makeup;
      L[i] *= g;
      R[i] *= g;
    }
    this.gr = maxGr;
  }
}

/**
 * Controlador: segue o volume (pico suavizado) do insert ou da entrada ao vivo e expõe
 * `level` 0..1 (escala em dB entre o piso e 0 dBFS, mais a sensibilidade). Quem usa o
 * valor é a engine, nos knobs ligados (`Project.links`). O áudio passa sem mudança.
 */
export class Follower extends Fx {
  private env = 0;
  level = 0;
  process(L: Float32Array, R: Float32Array, n: number, ctx: FxContext) {
    const live = str(this.p, 'input', 'Este insert') === 'Entrada ao vivo';
    const src = live ? ctx.liveIn : ([L, R] as [Float32Array, Float32Array]);
    const att = Math.exp(-1 / (num(this.p, 'attack', 5) * 0.001 * this.sr));
    const rel = Math.exp(-1 / (num(this.p, 'release', 200) * 0.001 * this.sr));
    let env = this.env;
    if (src) {
      const [a, b] = src;
      for (let i = 0; i < n; i++) {
        const x = Math.max(Math.abs(a[i]), Math.abs(b[i]));
        env = x + (env - x) * (x > env ? att : rel);
      }
    } else env *= Math.pow(rel, n);
    this.env = env < 1e-9 ? 0 : env;
    const floor = Math.min(-1, num(this.p, 'floor', -48));
    const db = 20 * Math.log10(this.env + 1e-12) + num(this.p, 'gain', 0);
    this.level = clamp((db - floor) / -floor, 0, 1);
    if (this.p.mute === true) {
      L.fill(0, 0, n);
      R.fill(0, 0, n);
    }
  }
}

class Delay extends Fx {
  private dl = new DelayLine(this.sr * 4);
  private dr = new DelayLine(this.sr * 4);
  private tl = new OnePole();
  private tr = new OnePole();
  protected update() {
    this.tl.setLowpass(num(this.p, 'tone', 5000), this.sr);
    this.tr.setLowpass(num(this.p, 'tone', 5000), this.sr);
  }
  process(L: Float32Array, R: Float32Array, n: number, ctx: FxContext) {
    const d = clamp((noteValueBeats(str(this.p, 'time', '1/8D')) * 60 / ctx.bpm) * this.sr, 1, this.sr * 4 - 4);
    const fb = num(this.p, 'feedback', 0.4);
    const pp = this.p.pingpong === true;
    for (let i = 0; i < n; i++) {
      const yl = this.dl.read(d);
      const yr = this.dr.read(d);
      const inl = L[i], inr = R[i];
      if (pp) {
        this.dl.write((inl + inr) * 0.5 + this.tl.lp(yr) * fb);
        this.dr.write(this.tr.lp(yl) * fb);
      } else {
        this.dl.write(inl + this.tl.lp(yl) * fb);
        this.dr.write(inr + this.tr.lp(yr) * fb);
      }
      L[i] = yl;
      R[i] = yr;
    }
  }
}

// Reverb estilo Freeverb (8 combs + 4 allpass por lado), com pré-delay.
const COMBS = [1116, 1188, 1277, 1356, 1422, 1491, 1557, 1617];
const ALLPASS = [556, 441, 341, 225];
class Reverb extends Fx {
  private combL: { buf: Float32Array; i: number; f: number }[] = [];
  private combR: { buf: Float32Array; i: number; f: number }[] = [];
  private apL: { buf: Float32Array; i: number }[] = [];
  private apR: { buf: Float32Array; i: number }[] = [];
  private pre = new DelayLine(this.sr * 0.25);
  private lc = [new OnePole(), new OnePole()];
  constructor(sr: number, type: EffectType, params: Params) {
    super(sr, type, params);
    const k = sr / 44100;
    for (const c of COMBS) {
      this.combL.push({ buf: new Float32Array(Math.round(c * k)), i: 0, f: 0 });
      this.combR.push({ buf: new Float32Array(Math.round((c + 23) * k)), i: 0, f: 0 });
    }
    for (const a of ALLPASS) {
      this.apL.push({ buf: new Float32Array(Math.round(a * k)), i: 0 });
      this.apR.push({ buf: new Float32Array(Math.round((a + 23) * k)), i: 0 });
    }
    this.update();
  }
  protected update() {
    if (!this.lc) return;
    for (const l of this.lc) l.setLowpass(num(this.p, 'lowcut', 150), this.sr);
  }
  process(L: Float32Array, R: Float32Array, n: number) {
    const room = 0.7 + num(this.p, 'size', 0.7) * 0.28;
    const damp = num(this.p, 'damp', 0.4) * 0.4;
    const width = num(this.p, 'width', 1);
    const pd = (num(this.p, 'predelay', 15) / 1000) * this.sr;
    const w1 = width / 2 + 0.5, w2 = (1 - width) / 2;
    for (let i = 0; i < n; i++) {
      this.pre.write((L[i] + R[i]) * 0.5);
      let x = pd > 1 ? this.pre.read(pd) : (L[i] + R[i]) * 0.5;
      x = this.lc[0].hp(x) * 0.03;
      let ol = 0, or = 0;
      for (let k = 0; k < 8; k++) {
        // + DN - DN: sem restos desnormais na cauda (deixavam o reverb muito lento no silêncio)
        const cl = this.combL[k];
        const yl = cl.buf[cl.i];
        cl.f = yl * (1 - damp) + cl.f * damp + DN - DN;
        cl.buf[cl.i] = x + cl.f * room;
        if (++cl.i === cl.buf.length) cl.i = 0;
        ol += yl;
        const cr = this.combR[k];
        const yr = cr.buf[cr.i];
        cr.f = yr * (1 - damp) + cr.f * damp + DN - DN;
        cr.buf[cr.i] = x + cr.f * room;
        if (++cr.i === cr.buf.length) cr.i = 0;
        or += yr;
      }
      for (let k = 0; k < 4; k++) {
        const al = this.apL[k];
        const bl = al.buf[al.i];
        al.buf[al.i] = ol + bl * 0.5 + DN - DN;
        if (++al.i === al.buf.length) al.i = 0;
        ol = bl - ol;
        const ar = this.apR[k];
        const br = ar.buf[ar.i];
        ar.buf[ar.i] = or + br * 0.5 + DN - DN;
        if (++ar.i === ar.buf.length) ar.i = 0;
        or = br - or;
      }
      L[i] = ol * w1 + or * w2;
      R[i] = or * w1 + ol * w2;
    }
  }
}

class Chorus extends Fx {
  private dl = new DelayLine(this.sr * 0.1);
  private dr = new DelayLine(this.sr * 0.1);
  private ph = 0;
  process(L: Float32Array, R: Float32Array, n: number) {
    const rate = num(this.p, 'rate', 0.8);
    const depth = num(this.p, 'depth', 0.5);
    const base = (num(this.p, 'delay', 12) / 1000) * this.sr;
    const fb = num(this.p, 'feedback', 0.1);
    for (let i = 0; i < n; i++) {
      this.ph += rate / this.sr;
      if (this.ph >= 1) this.ph -= 1;
      const ml = base * (1 + depth * 0.8 * Math.sin(TAU * this.ph));
      const mr = base * (1 + depth * 0.8 * Math.sin(TAU * (this.ph + 0.25)));
      const yl = this.dl.read(ml);
      const yr = this.dr.read(mr);
      this.dl.write(L[i] + yl * fb);
      this.dr.write(R[i] + yr * fb);
      L[i] = yl;
      R[i] = yr;
    }
  }
}

class Distortion extends Fx {
  private t = [new OnePole(), new OnePole()];
  protected update() {
    if (!this.t) return;
    for (const f of this.t) f.setLowpass(num(this.p, 'tone', 12000), this.sr);
  }
  constructor(sr: number, type: EffectType, params: Params) {
    super(sr, type, params);
    this.update();
  }
  process(L: Float32Array, R: Float32Array, n: number) {
    const mode = str(this.p, 'mode', 'soft');
    const drive = dbToGain(num(this.p, 'drive', 6));
    const out = dbToGain(num(this.p, 'output', -3));
    const shape = (x: number) => {
      x *= drive;
      switch (mode) {
        case 'hard':
          return clamp(x, -1, 1);
        case 'tube':
          return x >= 0 ? 1 - Math.exp(-x) : -1 + Math.exp(x * 1.2) ;
        case 'fold':
          return Math.sin(x);
        default:
          return Math.tanh(x);
      }
    };
    for (let i = 0; i < n; i++) {
      L[i] = this.t[0].lp(shape(L[i])) * out;
      R[i] = this.t[1].lp(shape(R[i])) * out;
    }
  }
}

class Bitcrusher extends Fx {
  private hold = [0, 0];
  private c = 0;
  process(L: Float32Array, R: Float32Array, n: number) {
    const steps = Math.pow(2, Math.round(num(this.p, 'bits', 8)) - 1);
    const ds = Math.max(1, Math.round(num(this.p, 'downsample', 4)));
    for (let i = 0; i < n; i++) {
      if (this.c++ % ds === 0) {
        this.hold[0] = Math.round(L[i] * steps) / steps;
        this.hold[1] = Math.round(R[i] * steps) / steps;
      }
      L[i] = this.hold[0];
      R[i] = this.hold[1];
    }
  }
}

class Stereo extends Fx {
  private lp = new OnePole();
  protected update() {
    if (!this.lp) return;
    this.lp.setLowpass(num(this.p, 'monoBelow', 10), this.sr);
  }
  constructor(sr: number, type: EffectType, params: Params) {
    super(sr, type, params);
    this.update();
  }
  process(L: Float32Array, R: Float32Array, n: number) {
    const width = num(this.p, 'width', 1);
    const g = dbToGain(num(this.p, 'gain'));
    const mono = num(this.p, 'monoBelow', 10) > 12;
    for (let i = 0; i < n; i++) {
      const m = (L[i] + R[i]) * 0.5;
      let s = (L[i] - R[i]) * 0.5;
      if (mono) s -= this.lp.lp(s);
      s *= width;
      L[i] = (m + s) * g;
      R[i] = (m - s) * g;
    }
  }
}

class Limiter extends Fx {
  private la = Math.round(this.sr * 0.003);
  private bl = new DelayLine(this.la + 8);
  private br = new DelayLine(this.la + 8);
  private env = 1;
  private peakHold = new Float32Array(this.la + 1);
  private ph = 0;
  process(L: Float32Array, R: Float32Array, n: number) {
    const g = dbToGain(num(this.p, 'gain'));
    const ceil = dbToGain(num(this.p, 'ceiling', -0.3));
    const rel = Math.exp(-1 / (num(this.p, 'release', 80) * 0.001 * this.sr));
    const att = Math.exp(-1 / (this.la * 0.5));
    let maxGr = 0;
    for (let i = 0; i < n; i++) {
      const l = L[i] * g, r = R[i] * g;
      this.bl.write(l);
      this.br.write(r);
      const pk = Math.max(Math.abs(l), Math.abs(r));
      this.peakHold[this.ph] = pk;
      this.ph = (this.ph + 1) % this.peakHold.length;
      let m = 0;
      for (let k = 0; k < this.peakHold.length; k += 4) if (this.peakHold[k] > m) m = this.peakHold[k];
      m = Math.max(m, pk);
      const target = m > ceil ? ceil / m : 1;
      this.env = target < this.env ? target + (this.env - target) * att : target + (this.env - target) * rel;
      const gr = -20 * Math.log10(this.env);
      if (gr > maxGr) maxGr = gr;
      L[i] = clamp(this.bl.read(this.la) * this.env, -ceil, ceil);
      R[i] = clamp(this.br.read(this.la) * this.env, -ceil, ceil);
    }
    this.gr = maxGr;
  }
}

/** Phaser clássico: cascata de allpass de 1ª ordem varrida por LFO, com realimentação. */
class Phaser extends Fx {
  private sl = new Float64Array(8);
  private sr2 = new Float64Array(8);
  private fbl = 0;
  private fbr = 0;
  private ph = 0;
  process(L: Float32Array, R: Float32Array, n: number) {
    const rate = num(this.p, 'rate', 0.4);
    const depth = num(this.p, 'depth', 0.8);
    const fb = num(this.p, 'feedback', 0.5);
    const center = num(this.p, 'center', 900);
    const stages = Number(str(this.p, 'stages', '6')) || 6;
    const span = 2.5 * depth; // oitavas para cada lado
    let al = 0, ar = 0;
    for (let i = 0; i < n; i++) {
      if ((i & 15) === 0) {
        this.ph += (rate * 16) / this.sr;
        if (this.ph >= 1) this.ph -= 1;
        const fl = center * Math.pow(2, span * Math.sin(TAU * this.ph));
        const fr = center * Math.pow(2, span * Math.sin(TAU * (this.ph + 0.25)));
        const tl = Math.tan((Math.PI * clamp(fl, 30, this.sr * 0.45)) / this.sr);
        const tr = Math.tan((Math.PI * clamp(fr, 30, this.sr * 0.45)) / this.sr);
        al = (tl - 1) / (tl + 1);
        ar = (tr - 1) / (tr + 1);
      }
      let xl = L[i] + this.fbl * fb;
      let xr = R[i] + this.fbr * fb;
      for (let k = 0; k < stages; k++) {
        const yl = al * xl + this.sl[k];
        this.sl[k] = xl - al * yl;
        xl = yl;
        const yr = ar * xr + this.sr2[k];
        this.sr2[k] = xr - ar * yr;
        xr = yr;
      }
      this.fbl = xl;
      this.fbr = xr;
      // soma com o seco: é isso que cria os vales do phaser
      L[i] = (L[i] + xl) * 0.5;
      R[i] = (R[i] + xr) * 0.5;
    }
  }
}

// ---------------------------------------------------------------- guitarra

/** Pares de filtros iguais para L e R. */
const pair = () => [new Biquad(), new Biquad()];

class Gate extends Fx {
  private env = 0;
  private g = 0;
  process(L: Float32Array, R: Float32Array, n: number) {
    const open = dbToGain(num(this.p, 'threshold', -55));
    const close = open * 0.5; // histerese: fecha um pouco abaixo de onde abre
    const att = Math.exp(-1 / (0.001 * this.sr));
    const rel = Math.exp(-1 / (num(this.p, 'release', 80) * 0.001 * this.sr));
    const envRel = Math.exp(-1 / (0.02 * this.sr));
    for (let i = 0; i < n; i++) {
      const x = Math.max(Math.abs(L[i]), Math.abs(R[i]));
      this.env = x > this.env ? x : this.env * envRel + DN - DN;
      const target = this.env > open ? 1 : this.env < close ? 0 : this.g > 0.5 ? 1 : 0;
      this.g = target > this.g ? target + (this.g - target) * att : target + (this.g - target) * rel;
      L[i] *= this.g;
      R[i] *= this.g;
    }
  }
}

/** ln(cosh x) sem estourar para |x| grande. */
const lncosh = (x: number) => {
  const a = Math.abs(x);
  return a + Math.log1p(Math.exp(-2 * a)) - Math.LN2;
};
/** Diodos assimétricos: o lado negativo satura antes (2 diodos contra 1), como em vários pedais. */
const OD_NEG = 1.6;
const odClip = (x: number) => (x >= 0 ? Math.tanh(x) : Math.tanh(OD_NEG * x) / OD_NEG);
const odClipInt = (x: number) => (x >= 0 ? lncosh(x) : lncosh(OD_NEG * x) / (OD_NEG * OD_NEG));

/**
 * Overdrive de pedal. O que dá o "molho" (e faltava na versão com tanh fixo):
 * - pré-ênfase suave (1ª ordem): graves ainda entram no clipe, com menos força, em vez de
 *   sumirem — corpo sem embolar;
 * - diodos assimétricos + polarização que se move com a palhetada (o capacitor de acoplamento
 *   carrega): a forma da onda e os harmônicos pares mudam com a dinâmica, o ataque "floresce";
 * - sag: palhetada forte comprime um pouco o ganho e solta devagar;
 * - antialias por antiderivada (ADAA), para não gerar frequências fora da série harmônica
 *   (o som "digital/robótico") mesmo no retorno ao vivo, sem sobreamostragem;
 * - depois do clipe: corcova de médios, tom em prateleira e passa-baixas que tira a fritura.
 */
class Overdrive extends Fx {
  private pre = [new OnePole(), new OnePole()];
  private mid = pair();
  private shelf = pair();
  private lp = pair();
  private lp2 = pair();
  private dc = [new OnePole(), new OnePole()];
  private env = [0, 0];
  private sag = [0, 0];
  private x1 = [0, 0];
  private F1 = [0, 0];
  private hpHz = 400;
  protected update() {
    if (!this.mid) return;
    const sr = this.sr;
    const tone = num(this.p, 'tone', 0.5);
    const drive = num(this.p, 'drive', 0.45);
    // com mais drive, o pedal corta um pouco mais de grave antes do clipe (não embola)
    this.hpHz = 220 + 260 * drive;
    for (const f of this.pre) f.setLowpass(this.hpHz, sr);
    for (const f of this.mid) f.setup('peak', 800, sr, 0.7, 3 + drive * 2);
    for (const f of this.shelf) f.setup('highshelf', 2200, sr, 0.7, -10 + tone * 16);
    for (const f of this.lp) f.setup('lowpass', Math.min(5200 + tone * 4000, sr * 0.45), sr, 0.6);
    for (const f of this.lp2) f.setup('lowpass', Math.min(11000, sr * 0.45), sr, 0.707);
    for (const f of this.dc) f.setLowpass(18, sr);
  }
  constructor(sr: number, type: EffectType, params: Params) {
    super(sr, type, params);
    this.update();
  }
  process(L: Float32Array, R: Float32Array, n: number) {
    const drive = num(this.p, 'drive', 0.45);
    const g = 1.5 + drive * drive * 55; // até ~35 dB: com a palheta leve ainda limpa um pouco
    const out = dbToGain(num(this.p, 'level', 0)) * 0.5;
    const envAtt = Math.exp(-1 / (0.002 * this.sr));
    const envRel = Math.exp(-1 / (0.09 * this.sr));
    const sagRel = Math.exp(-1 / (0.25 * this.sr));
    const sagAtt = Math.exp(-1 / (0.01 * this.sr));
    const bufs = [L, R];
    for (let c = 0; c < 2; c++) {
      const b = bufs[c], pre = this.pre[c], mid = this.mid[c], shelf = this.shelf[c], lp = this.lp[c], lp2 = this.lp2[c], dc = this.dc[c];
      let env = this.env[c], sag = this.sag[c], x1 = this.x1[c], F1 = this.F1[c];
      for (let i = 0; i < n; i++) {
        const x = b[i];
        // pré-ênfase: agudos/médios com ganho cheio, graves com ~1/4
        const low = pre.lp(x);
        const emph = x - low * 0.75;
        let v = emph * g * (1 - sag);
        // polarização que acompanha a palhetada (harmônicos pares que mudam com a dinâmica)
        const a = Math.abs(v);
        env = a > env ? a + (env - a) * envAtt : a + (env - a) * envRel + DN - DN;
        const e = env / (1 + env);
        v += 0.12 + 0.35 * e;
        // sag: o "fôlego" do pedal; ataque forte comprime e solta devagar
        const st = Math.min(0.2, e * 0.25);
        sag = st > sag ? st + (sag - st) * sagAtt : st + (sag - st) * sagRel + DN - DN;
        // clipe com antialias (ADAA de 1ª ordem)
        const Fv = odClipInt(v);
        const d = v - x1;
        let y = Math.abs(d) > 1e-5 ? (Fv - F1) / d : odClip((v + x1) * 0.5);
        x1 = v;
        F1 = Fv;
        // um pouco do sinal limpo (como o caminho de realimentação do pedal)
        y += x * 0.15;
        y = lp2.process(lp.process(shelf.process(mid.process(y))));
        b[i] = (y - dc.lp(y)) * out;
      }
      this.env[c] = env;
      this.sag[c] = sag;
      this.x1[c] = x1;
      this.F1[c] = F1;
    }
  }
}

class Fuzz extends Fx {
  private lp = pair();
  private hp = pair();
  private dc = [new OnePole(), new OnePole()];
  protected update() {
    if (!this.lp) return;
    const tone = num(this.p, 'tone', 0.5);
    for (const f of this.lp) f.setup('lowpass', 1200 * Math.pow(6, tone), this.sr, 0.7);
    for (const f of this.hp) f.setup('highpass', 60 + 200 * tone, this.sr, 0.7);
    for (const f of this.dc) f.setLowpass(12, this.sr);
  }
  constructor(sr: number, type: EffectType, params: Params) {
    super(sr, type, params);
    this.update();
  }
  process(L: Float32Array, R: Float32Array, n: number) {
    const amt = num(this.p, 'fuzz', 0.7);
    const g = 10 + amt * amt * 400;
    const out = dbToGain(num(this.p, 'level', -6));
    const bufs = [L, R];
    for (let c = 0; c < 2; c++) {
      const b = bufs[c];
      for (let i = 0; i < n; i++) {
        const v = this.hp[c].process(b[i]) * g;
        // clipagem assimétrica: lado positivo duro, negativo mais macio
        let y = v > 0 ? Math.min(1, v) : Math.tanh(v * 0.6);
        y = this.lp[c].process(y);
        b[i] = (y - this.dc[c].lp(y)) * out * 0.7;
      }
    }
  }
}

class Amp extends Fx {
  private inHp = pair();
  private inter = pair(); // entre os estágios do pré
  private bass = pair();
  private mid = pair();
  private treble = pair();
  private pres = pair();
  private dc = [new OnePole(), new OnePole()];
  protected update() {
    if (!this.inHp) return;
    const p = this.p, sr = this.sr;
    const db = (k: string, range: number) => (num(p, k, 0.5) - 0.5) * 2 * range;
    for (const f of this.inHp) f.setup('highpass', 90, sr, 0.7);
    for (const f of this.inter) f.setup('lowpass', str(p, 'channel') === 'clean' ? 9000 : 6500, sr, 0.7);
    for (const f of this.bass) f.setup('lowshelf', 120, sr, 0.7, db('bass', 12));
    for (const f of this.mid) f.setup('peak', 650, sr, 0.8, db('mid', 12));
    for (const f of this.treble) f.setup('highshelf', 2800, sr, 0.7, db('treble', 12));
    for (const f of this.pres) f.setup('peak', 4500, sr, 0.9, db('presence', 9));
    for (const f of this.dc) f.setLowpass(8, sr);
  }
  constructor(sr: number, type: EffectType, params: Params) {
    super(sr, type, params);
    this.update();
  }
  process(L: Float32Array, R: Float32Array, n: number) {
    const ch = str(this.p, 'channel', 'crunch');
    const gain = num(this.p, 'gain', 0.5);
    const range = ch === 'clean' ? [1, 5] : ch === 'crunch' ? [4, 45] : [20, 220];
    const pre = range[0] * Math.pow(range[1] / range[0], gain);
    const two = ch === 'lead'; // canal lead tem um estágio a mais
    const master = dbToGain(num(this.p, 'master', -8));
    const norm = 1 / Math.tanh(Math.min(pre, 3));
    const bufs = [L, R];
    for (let c = 0; c < 2; c++) {
      const b = bufs[c];
      for (let i = 0; i < n; i++) {
        let x = this.inHp[c].process(b[i]) * pre;
        x = Math.tanh(x + 0.1) - 0.0997; // válvula de pré (assimetria leve)
        if (two) x = Math.tanh(this.inter[c].process(x) * 3.2);
        else x = this.inter[c].process(x);
        x = this.treble[c].process(this.mid[c].process(this.bass[c].process(x * norm)));
        // power amp: satura suave quando o master está alto
        x = Math.tanh(x * master * 2.2) * 0.62;
        x = this.pres[c].process(x);
        b[i] = x - this.dc[c].lp(x);
      }
    }
  }
}

const CABS: Record<string, { hp: number; res: [number, number]; mid: [number, number, number]; lp: number; lp2: number }> = {
  '1x12 combo': { hp: 90, res: [130, 3], mid: [1800, 1.2, 3], lp: 5200, lp2: 6500 },
  '2x12 aberta': { hp: 80, res: [110, 2], mid: [2400, 1.0, 2.5], lp: 5800, lp2: 7500 },
  '4x12 britânica': { hp: 75, res: [95, 4], mid: [1500, 0.9, 4], lp: 4300, lp2: 5600 },
  '4x12 moderna': { hp: 70, res: [85, 5], mid: [700, 1.1, -3], lp: 4800, lp2: 6200 },
};

class Cab extends Fx {
  private f: Biquad[][] = [];
  protected update() {
    const c = CABS[str(this.p, 'cab', '2x12 aberta')] ?? CABS['2x12 aberta'];
    const mic = num(this.p, 'mic', 0.4); // 0 = centro (brilhante), 1 = borda (escuro)
    const low = num(this.p, 'low', 0.5);
    if (!this.f.length) this.f = [0, 1].map(() => [new Biquad(), new Biquad(), new Biquad(), new Biquad(), new Biquad(), new Biquad()]);
    for (const b of this.f) {
      b[0].setup('highpass', c.hp, this.sr, 0.8);
      b[1].setup('peak', c.res[0], this.sr, 1.4, c.res[1] * (0.4 + low * 1.2));
      b[2].setup('peak', c.mid[0], this.sr, c.mid[1], c.mid[2] + (0.5 - mic) * 4);
      b[3].setup('lowpass', c.lp * Math.pow(0.55, mic), this.sr, 0.9);
      b[4].setup('lowpass', c.lp2 * Math.pow(0.6, mic), this.sr, 0.6);
      b[5].setup('peak', 3200, this.sr, 2, -2 - mic * 3); // vale típico de alto-falante
    }
  }
  process(L: Float32Array, R: Float32Array, n: number) {
    const out = dbToGain(num(this.p, 'level', 0)) * 1.4;
    const bufs = [L, R];
    for (let c = 0; c < 2; c++) {
      const b = bufs[c], f = this.f[c];
      for (let i = 0; i < n; i++) {
        let x = b[i];
        for (let k = 0; k < 6; k++) x = f[k].process(x);
        b[i] = x * out;
      }
    }
  }
}

class Wah extends Fx {
  private f = [new Svf(this.sr), new Svf(this.sr)];
  private env = 0;
  private ph = 0;
  private pos = 0.5;
  process(L: Float32Array, R: Float32Array, n: number) {
    const mode = str(this.p, 'mode', 'auto');
    const sens = num(this.p, 'sens', 0.6);
    const rate = num(this.p, 'rate', 1.5);
    const q = 0.55 + num(this.p, 'q', 0.75) * 0.4;
    const rel = Math.exp(-1 / (0.12 * this.sr)), att = Math.exp(-1 / (0.004 * this.sr));
    for (let i = 0; i < n; i++) {
      const x = Math.max(Math.abs(L[i]), Math.abs(R[i]));
      this.env = x + (this.env - x) * (x > this.env ? att : rel) + DN - DN;
      if ((i & 15) === 0) {
        let target: number;
        if (mode === 'pedal') target = num(this.p, 'pedal', 0.5);
        else if (mode === 'lfo') {
          this.ph = (this.ph + (16 * rate) / this.sr) % 1;
          target = 0.5 - 0.5 * Math.cos(TAU * this.ph);
        } else target = clamp(this.env * (2 + sens * 30), 0, 1);
        this.pos += (target - this.pos) * 0.3;
        const fc = 350 * Math.pow(2400 / 350, this.pos);
        this.f[0].set(fc, q);
        this.f[1].set(fc, q);
      }
      L[i] = this.f[0].process(L[i], 2) * 1.8;
      R[i] = this.f[1].process(R[i], 2) * 1.8;
    }
  }
}

class Tremolo extends Fx {
  private ph = 0;
  process(L: Float32Array, R: Float32Array, n: number) {
    const rate = num(this.p, 'rate', 5), depth = num(this.p, 'depth', 0.6);
    const wave = str(this.p, 'wave', 'sine');
    const inc = rate / this.sr;
    for (let i = 0; i < n; i++) {
      this.ph = (this.ph + inc) % 1;
      const w = wave === 'square' ? (this.ph < 0.5 ? 1 : 0) : wave === 'triangle' ? 1 - Math.abs(this.ph * 2 - 1) : 0.5 + 0.5 * Math.sin(TAU * this.ph);
      const g = 1 - depth * (1 - w);
      L[i] *= g;
      R[i] *= g;
    }
  }
}

/**
 * Capotraste / oitavador (WSOLA): o som sai em grãos de uma janela (Hann, 50% de
 * sobreposição) lidos de uma linha de atraso na velocidade do novo tom. Cada grão novo
 * começa no ponto, perto do ideal, em que a forma de onda mais combina com a do grão que
 * está saindo (correlação), então as emendas ficam em fase e não "tremem". Mudanças pequenas
 * de tom usam grãos longos (poucas emendas). Janelas maiores soam melhor em notas graves.
 */
class Capo extends Fx {
  private size = 1 << 16;
  private bl = new Float32Array(this.size);
  private br = new Float32Array(this.size);
  private mono = new Float32Array(this.size);
  private w = 0;
  private ratio = 1;
  private W = 0;
  private hann = new Float32Array(0);
  /** grãos: posição de leitura inicial (amostra absoluta) e idade em amostras */
  private gs = [0, 0];
  private gk = [-1, -1];
  private next = 0;
  private t = 0;
  protected update() {
    const st = num(this.p, 'semis') + 12 * num(this.p, 'octave') + num(this.p, 'cents') / 100;
    this.ratio = Math.pow(2, st / 12);
    // o grão dura o tempo de a leitura se afastar uma janela da escrita: mudanças pequenas de
    // tom ganham grãos longos (poucas emendas, acordes limpos), oitavas grãos mais curtos
    const win = Math.max(64, (num(this.p, 'grain', 45) / 1000) * this.sr);
    const len = Math.abs(1 - this.ratio) < 1e-6 ? win : win / Math.abs(1 - this.ratio);
    const W = 2 * Math.round(Math.min(0.3 * this.sr, Math.max(win, len)) / 2);
    if (W !== this.W) {
      this.W = W;
      this.hann = new Float32Array(W);
      for (let i = 0; i < W; i++) this.hann[i] = 0.5 - 0.5 * Math.cos((TAU * i) / W);
      this.gk = [-1, -1];
      this.t = 0;
    }
  }
  private read(b: Float32Array, pos: number) {
    const i = Math.floor(pos);
    const f = pos - i;
    const m = this.size - 1;
    return b[i & m] * (1 - f) + b[(i + 1) & m] * f;
  }
  /** Começo do grão novo: perto do ideal, onde a onda mais parece com a do grão que sai. */
  private startGrain(): number {
    const sr = this.sr, W = this.W, r = this.ratio, m = this.size - 1, x = this.mono;
    const seek = Math.round(0.012 * sr); // faixa de busca (período de ~80 Hz)
    const L = Math.round(0.008 * sr); // trecho comparado
    // atraso mínimo para nunca ler o que ainda não chegou (subindo o tom a leitura alcança a escrita)
    const nominal = this.w - (Math.max(0, (r - 1) * W) + L + 2);
    const old = this.gk[this.next ^ 1] >= 0 ? this.gs[this.next ^ 1] + r * this.gk[this.next ^ 1] : -1;
    if (old < 0 || old + L > this.w) return nominal;
    const ref = Math.floor(old);
    let e0 = 0;
    for (let j = 0; j < L; j += 2) e0 += x[(ref + j) & m] ** 2;
    if (e0 < 1e-9) return nominal;
    const score = (s: number) => {
      let c = 0, e = 1e-9;
      for (let j = 0; j < L; j += 2) {
        const v = x[(s + j) & m];
        c += x[(ref + j) & m] * v;
        e += v * v;
      }
      return c / Math.sqrt(e);
    };
    let best = nominal, bs = -Infinity;
    for (let s = nominal - seek; s <= nominal; s += 2) {
      const v = score(s);
      if (v > bs) (bs = v), (best = s);
    }
    for (const s of [best - 1, best + 1]) {
      if (s > nominal) continue;
      const v = score(s);
      if (v > bs) (bs = v), (best = s);
    }
    // sem uma emenda que combine bem (acordes cheios, ruído), fica no ponto ideal
    if (bs / Math.sqrt(e0) < 0.9) return nominal;
    return best;
  }
  process(L: Float32Array, R: Float32Array, n: number) {
    const m = this.size - 1;
    const pass = Math.abs(this.ratio - 1) < 1e-6;
    const W = this.W, H = W >> 1, r = this.ratio, h = this.hann;
    for (let i = 0; i < n; i++) {
      const wi = this.w & m;
      this.bl[wi] = L[i];
      this.br[wi] = R[i];
      this.mono[wi] = L[i] + R[i];
      this.w++;
      if (pass) {
        // sem mudança de tom: passa direto (e continua enchendo a linha para trocar sem estalo)
        this.gk[0] = this.gk[1] = -1;
        this.t = 0;
        continue;
      }
      if (this.t === 0) {
        this.gs[this.next] = this.startGrain();
        this.gk[this.next] = 0;
        this.next ^= 1;
      }
      if (++this.t >= H) this.t = 0;
      let l = 0, rr = 0;
      for (let g = 0; g < 2; g++) {
        const k = this.gk[g];
        if (k < 0) continue;
        const pos = this.gs[g] + r * k;
        const a = h[k];
        l += this.read(this.bl, pos) * a;
        rr += this.read(this.br, pos) * a;
        this.gk[g] = k + 1 >= W ? -1 : k + 1;
      }
      L[i] = l;
      R[i] = rr;
    }
    if (this.w > 1 << 30) {
      // evita perder precisão com o tempo (posições dos grãos andam junto)
      const shift = this.w - (this.w & m);
      this.w -= shift;
      this.gs[0] -= shift;
      this.gs[1] -= shift;
    }
  }
}

export function createEffect(sr: number, type: EffectType, params: Params): Fx {
  const fx = makeEffect(sr, type, params);
  fx.setParams(params); // update() só depois que os campos da subclasse existem
  return fx;
}

function makeEffect(sr: number, type: EffectType, params: Params): Fx {
  switch (type) {
    case 'phaser': return new Phaser(sr, type, params);
    case 'eq': return new Eq(sr, type, params);
    case 'filter': return new FilterFx(sr, type, params);
    case 'compressor': return new Compressor(sr, type, params);
    case 'delay': return new Delay(sr, type, params);
    case 'reverb': return new Reverb(sr, type, params);
    case 'chorus': return new Chorus(sr, type, params);
    case 'distortion': return new Distortion(sr, type, params);
    case 'bitcrusher': return new Bitcrusher(sr, type, params);
    case 'stereo': return new Stereo(sr, type, params);
    case 'limiter': return new Limiter(sr, type, params);
    case 'gate': return new Gate(sr, type, params);
    case 'overdrive': return new Overdrive(sr, type, params);
    case 'fuzz': return new Fuzz(sr, type, params);
    case 'amp': return new Amp(sr, type, params);
    case 'cab': return new Cab(sr, type, params);
    case 'wah': return new Wah(sr, type, params);
    case 'tremolo': return new Tremolo(sr, type, params);
    case 'capo': return new Capo(sr, type, params);
    case 'follower': return new Follower(sr, type, params);
  }
}

// ---------------------------------------------------------------- alta qualidade (reamp)

/** Efeitos que distorcem: geram harmônicos acima de Nyquist e precisam de sobreamostragem. */
const NONLINEAR: EffectType[] = ['amp', 'overdrive', 'fuzz', 'distortion'];
const BUTTER8_Q = [0.5098, 0.6013, 0.9, 2.5629];

/** Roda o efeito numa taxa 4x maior, com filtros antialias na subida e na descida. */
class Oversampled extends Fx {
  private inner: Fx;
  private up = [BUTTER8_Q.map(() => new Biquad()), BUTTER8_Q.map(() => new Biquad())];
  private down = [BUTTER8_Q.map(() => new Biquad()), BUTTER8_Q.map(() => new Biquad())];
  private bl = new Float32Array(0);
  private br = new Float32Array(0);
  constructor(sr: number, type: EffectType, params: Params, private k = 4) {
    super(sr, type, params);
    this.inner = createEffect(sr * k, type, params);
    for (const set of [...this.up, ...this.down]) set.forEach((f, i) => f.setup('lowpass', sr * 0.45, sr * k, BUTTER8_Q[i]));
  }
  setParams(params: Params) {
    super.setParams(params);
    this.inner?.setParams(params);
  }
  process(L: Float32Array, R: Float32Array, n: number, ctx: FxContext) {
    const k = this.k, m = n * k;
    if (this.bl.length < m) {
      this.bl = new Float32Array(m);
      this.br = new Float32Array(m);
    }
    const io: [Float32Array, Float32Array][] = [[L, this.bl], [R, this.br]];
    io.forEach(([x, b], c) => {
      const f = this.up[c];
      for (let i = 0; i < m; i++) {
        let v = i % k === 0 ? x[i / k] * k : 0; // zeros entre as amostras
        for (let j = 0; j < 4; j++) v = f[j].process(v);
        b[i] = v;
      }
    });
    this.inner.process(this.bl.subarray(0, m), this.br.subarray(0, m), m, { ...ctx, sr: this.sr * k });
    io.forEach(([x, b], c) => {
      const f = this.down[c];
      for (let i = 0; i < m; i++) {
        let v = b[i];
        for (let j = 0; j < 4; j++) v = f[j].process(v);
        if (i % k === 0) x[i / k] = v;
      }
    });
  }
}

/** Efeito para render em alta qualidade (os que distorcem rodam sobreamostrados). */
export function createEffectHQ(sr: number, type: EffectType, params: Params): Fx {
  if (!NONLINEAR.includes(type)) return createEffect(sr, type, params);
  const fx = new Oversampled(sr, type, params);
  fx.setParams(params);
  return fx;
}

/**
 * Passa um áudio por uma cadeia de efeitos em alta qualidade (reamp). Acrescenta
 * uma cauda para reverb/delay e corta o silêncio que sobrar no fim.
 */
export function renderChain(
  sr: number,
  chain: { type: EffectType; enabled: boolean; mix: number; params: Params }[],
  L: Float32Array,
  R: Float32Array,
  opt: { bpm?: number; tailSec?: number; outGainDb?: number; hq?: boolean } = {},
): [Float32Array, Float32Array] {
  const tail = Math.round((opt.tailSec ?? 2) * sr);
  const n = L.length + tail;
  const oL = new Float32Array(n), oR = new Float32Array(n);
  oL.set(L);
  oR.set(R);
  const fxs = chain.filter((c) => c.enabled).map((c) => ({ c, fx: opt.hq === false ? createEffect(sr, c.type, c.params) : createEffectHQ(sr, c.type, c.params) }));
  const ctx: FxContext = { sr, bpm: opt.bpm ?? 120, insertBus: () => undefined, beat: 0 };
  const B = 256;
  const dl = new Float32Array(B), dr = new Float32Array(B);
  for (let i = 0; i < n; i += B) {
    const m = Math.min(B, n - i);
    const l = oL.subarray(i, i + m), r = oR.subarray(i, i + m);
    ctx.beat = (i / sr) * (ctx.bpm / 60);
    for (const { c, fx } of fxs) {
      if (c.mix >= 0.999) fx.process(l, r, m, ctx);
      else {
        dl.set(l);
        dr.set(r);
        fx.process(l, r, m, ctx);
        for (let j = 0; j < m; j++) {
          l[j] = l[j] * c.mix + dl[j] * (1 - c.mix);
          r[j] = r[j] * c.mix + dr[j] * (1 - c.mix);
        }
      }
    }
  }
  const g = Math.pow(10, (opt.outGainDb ?? 0) / 20);
  if (g !== 1) for (let i = 0; i < n; i++) (oL[i] *= g), (oR[i] *= g);
  // corta a cauda que ficou em silêncio (abaixo de -66 dB), com um fade curto
  const floor = Math.pow(10, -66 / 20);
  let end = n;
  while (end > L.length && Math.abs(oL[end - 1]) < floor && Math.abs(oR[end - 1]) < floor) end--;
  const fade = Math.min(end, Math.round(0.01 * sr));
  for (let i = 0; i < fade; i++) {
    const k = i / fade;
    oL[end - 1 - i] *= k;
    oR[end - 1 - i] *= k;
  }
  return [oL.slice(0, end), oR.slice(0, end)];
}
