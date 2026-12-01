// Arpejador por canal (aba de configurações de qualquer instrumento): as notas seguradas
// juntas — do teclado, do piano roll ou dos patterns tocando — viram uma sequência de notas
// no ritmo da música. Fica entre as notas e o instrumento, dentro da engine, então vale ao
// vivo, na reprodução, no render offline e na análise.

import { PPQ } from './model.js';

export type ArpMode = 'up' | 'down' | 'pingpong' | 'pingpong2' | 'random';

export interface ArpSettings {
  on: boolean;
  mode: ArpMode;
  /** Quantas oitavas o arpejo percorre (1 = só as notas tocadas). */
  octaves: number;
  /** Notas por tempo (semínima): 1 = semínimas, 2 = colcheias, 3 = tercinas, 4 = semicolcheias... */
  rate: number;
  /** Duração de cada nota em relação ao passo (0.05..1). */
  gate: number;
}

export const ARP_DEFAULT: ArpSettings = { on: false, mode: 'up', octaves: 1, rate: 4, gate: 0.6 };

export const ARP_MODES: [ArpMode, string, string][] = [
  ['up', 'Para cima', 'Da nota mais grave para a mais aguda (e as oitavas acima)'],
  ['down', 'Para baixo', 'Começa lá em cima (na oitava mais alta) e desce até a nota mais grave'],
  ['pingpong', 'Ping-pong', 'Sobe e desce sem repetir as pontas'],
  ['pingpong2', 'Ping-pong com pontas', 'Sobe e desce repetindo a nota de cima e a de baixo'],
  ['random', 'Aleatório', 'As notas do arpejo em ordem aleatória'],
];

/** Velocidades oferecidas: notas por tempo e o nome musical. */
export const ARP_RATES: [number, string][] = [
  [1, '1/4'],
  [2, '1/8'],
  [3, '1/8 T'],
  [4, '1/16'],
  [6, '1/16 T'],
  [8, '1/32'],
];

export function arpSettings(a: Partial<ArpSettings> | undefined): ArpSettings {
  const s = { ...ARP_DEFAULT, ...(a ?? {}) };
  return {
    on: !!s.on,
    mode: ARP_MODES.some((m) => m[0] === s.mode) ? s.mode : 'up',
    octaves: Math.max(1, Math.min(4, Math.round(s.octaves))),
    rate: Math.max(0.25, Math.min(16, s.rate)),
    gate: Math.max(0.05, Math.min(1, s.gate)),
  };
}

/** A sequência de teclas do arpejo para as teclas seguradas (ordenadas). */
export function arpSequence(keys: number[], mode: ArpMode, octaves: number): number[] {
  const base = [...new Set(keys)].sort((a, b) => a - b);
  if (!base.length) return [];
  const up: number[] = [];
  for (let o = 0; o < octaves; o++) for (const k of base) if (k + o * 12 <= 127) up.push(k + o * 12);
  if (mode === 'down') return [...up].reverse();
  if (mode === 'pingpong') return up.length > 2 ? [...up, ...up.slice(1, -1).reverse()] : up;
  if (mode === 'pingpong2') return up.length > 1 ? [...up, ...[...up].reverse()] : up;
  return up; // up e random (o aleatório sorteia dentro desta lista)
}

interface Held {
  key: number;
  vel: number;
  pan: number;
  /** Amostras até soltar (Infinity = segurada ao vivo até o liveOff). */
  left: number;
  /** Quadro do bloco atual em que ela começa (notas da sequência). */
  at: number;
}

/** Nota que o arpejador manda tocar. */
export interface ArpNote {
  frame: number;
  key: number;
  vel: number;
  pan: number;
  gateTicks: number;
}

export class Arpeggiator {
  private held: Held[] = [];
  private idx = 0;
  private lastKey = -1;
  /** Posição do relógio do arpejo (ticks) no começo do próximo bloco. */
  private phase = 0;
  /** Tick do último passo disparado (para não repetir o mesmo passo). */
  private lastStep = -Infinity;
  /** Estava sem nota: a próxima tecla começa o arpejo na hora (ao vivo). */
  private idle = true;
  private seed = 12345;

  get active() {
    return this.held.length > 0;
  }

  /** Tecla apertada ao vivo (gateFrames null = até soltar). */
  press(key: number, vel: number, gateFrames: number | null) {
    this.held = this.held.filter((h) => h.key !== key);
    this.held.push({ key, vel, pan: 0, left: gateFrames ?? Infinity, at: 0 });
  }
  release(key: number) {
    this.held = this.held.filter((h) => h.key !== key);
  }
  clear() {
    this.held = [];
    this.idle = true;
  }

  private rand() {
    this.seed = (this.seed * 1103515245 + 12345) & 0x7fffffff;
    return this.seed / 0x7fffffff;
  }

  private next(s: ArpSettings): number | null {
    const seq = arpSequence(
      this.held.map((h) => h.key),
      s.mode,
      s.octaves,
    );
    if (!seq.length) return null;
    if (s.mode === 'random') {
      let k = seq[Math.floor(this.rand() * seq.length)];
      // evita repetir a mesma nota seguida quando há outras
      if (seq.length > 1 && k === this.lastKey) k = seq[(seq.indexOf(k) + 1 + Math.floor(this.rand() * (seq.length - 1))) % seq.length];
      this.lastKey = k;
      return k;
    }
    const k = seq[this.idx % seq.length];
    this.idx = (this.idx + 1) % seq.length;
    return k;
  }

  /**
   * Um bloco de n amostras. `input` são as notas da sequência que começam neste bloco;
   * `transportTick` é a posição da música no começo do bloco (null parado: relógio livre).
   * Devolve as notas do arpejo deste bloco.
   */
  process(s: ArpSettings, input: { frame: number; key: number; vel: number; pan: number; gateTicks: number }[], n: number, tps: number, transportTick: number | null): ArpNote[] {
    const out: ArpNote[] = [];
    const stepTicks = PPQ / s.rate;
    for (const e of input) {
      this.held = this.held.filter((h) => h.key !== e.key);
      this.held.push({ key: e.key, vel: e.vel, pan: e.pan, left: Math.max(1, Math.round(e.gateTicks / tps)), at: e.frame });
    }
    if (transportTick !== null) {
      // tocando: o arpejo segue a grade da música (a agulha andou para trás = loop ou seek)
      if (transportTick + 1e-6 < this.phase - stepTicks) this.lastStep = -Infinity;
      this.phase = transportTick;
    }
    const p0 = this.phase;
    const end = p0 + n * tps;
    // começo de um arpejo ao vivo: a primeira nota sai já, sem esperar a grade
    if (this.idle && this.held.length && transportTick === null) {
      this.lastStep = -Infinity;
      this.phase = p0 - (p0 % stepTicks);
    }
    const base = this.phase;
    for (let k = Math.ceil((base - 1e-6) / stepTicks); k * stepTicks < base + n * tps; k++) {
      const t = k * stepTicks;
      if (t <= this.lastStep + 1e-6) continue;
      const frame = Math.max(0, Math.min(n - 1, Math.floor((t - base) / tps)));
      // notas que já começaram neste ponto (folga de 1 amostra) e não acabaram
      const live = this.held.filter((h) => h.at <= frame + 1 && h.left > frame - h.at);
      if (!live.length) continue;
      const saved = this.held;
      this.held = live;
      const key = this.next(s);
      this.held = saved;
      this.lastStep = t;
      if (key === null) continue;
      const src = live.find((h) => h.key === key % 12 + Math.floor(h.key / 12) * 12) ?? live[0];
      out.push({ frame, key, vel: src.vel, pan: src.pan, gateTicks: stepTicks * s.gate });
    }
    // o tempo passa: as notas da sequência vão acabando
    for (const h of this.held) {
      if (h.left !== Infinity) h.left -= n - h.at;
      h.at = 0;
    }
    this.held = this.held.filter((h) => h.left > 0);
    if (!this.held.length) {
      this.idx = 0;
      this.idle = true;
    } else this.idle = false;
    this.phase = transportTick !== null ? end : base + n * tps;
    return out;
  }
}
