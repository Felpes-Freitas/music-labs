// Modelo de projeto do Music Labs. Tudo aqui é JSON puro para poder viajar entre
// navegador, servidor, engine de áudio e MCP sem conversão.

export const PPQ = 96; // ticks por semínima
export const STEP = PPQ / 4; // uma semicolcheia (um "step" do rack)

export type ParamValue = number | string | boolean;
export type Params = Record<string, ParamValue>;

export interface Note {
  id: string;
  key: number; // MIDI, 60 = C4
  pos: number; // ticks desde o início do pattern
  len: number; // ticks
  vel: number; // 0..1
  pan?: number; // -1..1
  slide?: boolean;
  mute?: boolean;
}

export type InstrumentType = 'synth' | 'prisma' | 'sampler' | 'drum' | 'pluck' | 'fm' | 'pads' | 'audio';

export interface Channel {
  id: string;
  name: string;
  color: string;
  type: InstrumentType;
  params: Params;
  volume: number; // ganho linear, 0.78 ≈ -2 dB (padrão)
  pan: number; // -1..1
  pitch: number; // transposição em semitons (nota raiz = C4 - pitch)
  /** Ajuste fino em cents (-100..100). */
  fine?: number;
  /** Sampler: 'stretch' muda o tom sem mudar o andamento; 'resample' é a reamostragem clássica. */
  pitchMode?: 'stretch' | 'resample';
  mute: boolean;
  insert: number; // índice do insert do mixer (0 = master)
  /** Até 4 efeitos aplicados ao som do canal antes do mixer. */
  effects?: Effect[];
  /**
   * Canal de áudio gravado pelo amp: a cadeia de pedais (reamp). `sig` = assinatura da
   * cadeia com que a versão processada foi feita (core/reamp.ts).
   */
  amp?: { chain: Effect[]; outGainDb: number; sig?: string };
  /**
   * Ferramenta que o canal (tipo "audio") é no rack: Amp, Melodify ou Stitcher. Livre (sem
   * áudio) a ferramenta abre para gravar; ligada, abre no áudio que ela gravou (core/toolchan.ts).
   */
  tool?: ToolKind;
  /** Sessão do Stitcher deste canal (canal com tool "stitch"). */
  stitch?: StitchSession | null;
  /**
   * Tom geral da música (Project.transpose): true = este canal não muda de tom. Sem o campo,
   * bateria, Soundpad e samples de percussão ignoram e o resto acompanha (core/transpose.ts).
   */
  ignoreTranspose?: boolean;
  /** Arpejador do canal (core/arp.ts): notas seguradas juntas viram um arpejo no ritmo da música. */
  arp?: Partial<import('./arp.js').ArpSettings>;
}

/** Ferramentas que viram canais no rack. */
export type ToolKind = 'amp' | 'tune' | 'stitch';

export interface Pattern {
  id: string;
  name: string;
  color: string;
  /** Comprimento em steps; 0 = automático (arredonda para o compasso). */
  length: number;
  notes: Record<string, Note[]>; // por channel id
  /** Canais postos neste pattern sem notas (grupo do rack; ex.: o canal de um áudio). */
  channels?: string[];
}

export interface Clip {
  id: string;
  track: number;
  pos: number; // ticks
  len: number; // ticks
  patternId: string; // '' em clipes de áudio e de automação
  offset: number; // ticks dentro do pattern
  muted?: boolean;
  /** pattern (padrão), audio (arquivo tocado no tempo) ou auto (automação de um parâmetro). */
  kind?: 'pattern' | 'audio' | 'auto';
  // clipe de áudio
  sample?: string;
  /** Canal de áudio (tipo "audio") por onde o clipe toca: volume, pan, efeitos e insert. */
  channel?: string;
  startSec?: number; // ponto do arquivo onde o clipe começa
  gain?: number;
  insert?: number; // insert do mixer para onde o áudio vai
  // clipe de automação
  target?: AutoTarget;
  points?: AutoPoint[];
  /** Função da Central de Automações que gerou os pontos (recalculados ao redimensionar). */
  gen?: import('./autogen.js').AutoGen;
}

/** Parâmetro automatizado: caminho no projeto e faixa de valores. */
export interface AutoTarget {
  path: (string | number)[];
  min: number;
  max: number;
  log?: boolean;
  label: string;
}

/**
 * Ligação de um knob a um Controlador (efeito `follower`): o volume que passa pelo
 * Controlador move o parâmetro em tempo real. O valor do knob é o ponto de repouso e
 * `depth` (-1..1, na faixa normalizada do parâmetro) diz quanto ele anda com o volume no
 * máximo; negativo abaixa (ducking).
 */
export interface CtlLink {
  id: string;
  /** Id do efeito Controlador (num insert do mixer ou num canal). */
  source: string;
  target: AutoTarget;
  depth: number;
}

/** Ponto de automação: t em ticks desde o início do clipe, v normalizado 0..1. */
export interface AutoPoint {
  t: number;
  v: number;
}

export const isPatternClip = (c: Clip) => !c.kind || c.kind === 'pattern';

/** Valor da automação num instante (ticks desde o início do clipe), já na escala do parâmetro. */
export function autoValue(c: Clip, t: number): number | null {
  const pts = c.points;
  const tg = c.target;
  if (!pts?.length || !tg) return null;
  let v = pts[0].v;
  if (t >= pts[pts.length - 1].t) v = pts[pts.length - 1].v;
  else
    for (let i = 1; i < pts.length; i++)
      if (t < pts[i].t) {
        const a = pts[i - 1], b = pts[i];
        v = b.t > a.t ? a.v + ((b.v - a.v) * (t - a.t)) / (b.t - a.t) : b.v;
        break;
      }
  return tg.log && tg.min > 0 ? tg.min * Math.pow(tg.max / tg.min, v) : tg.min + v * (tg.max - tg.min);
}

export interface Track {
  id: string;
  name: string;
  color: string;
  mute: boolean;
}

export type EffectType =
  | 'phaser'
  | 'eq'
  | 'filter'
  | 'compressor'
  | 'delay'
  | 'reverb'
  | 'chorus'
  | 'distortion'
  | 'bitcrusher'
  | 'stereo'
  | 'limiter'
  | 'gate'
  | 'overdrive'
  | 'fuzz'
  | 'amp'
  | 'cab'
  | 'wah'
  | 'tremolo'
  | 'capo'
  | 'follower';

export interface Effect {
  id: string;
  type: EffectType;
  enabled: boolean;
  mix: number; // 0..1 dry/wet
  params: Params;
}

export interface Insert {
  id: string;
  name: string;
  color: string;
  volume: number; // ganho linear
  pan: number;
  mute: boolean;
  solo: boolean;
  /** Para onde o insert envia; -1 só para o master (índice 0 não roteia). */
  output: number;
  effects: Effect[];
}

/** Identificador gravado nos arquivos de projeto e a extensão deles. */
export const PROJECT_FORMAT = 'mlstudio';
export const PROJECT_EXT = '.mlstudio';

/** É um projeto do Music Labs? Aceita também arquivos de versões antigas (mesma estrutura, outro identificador). */
export function isProjectData(p: unknown): p is Project {
  const o = p as Partial<Project> | null;
  return !!o && typeof o === 'object' && typeof o.format === 'string' && Array.isArray(o.channels) && Array.isArray(o.patterns) && Array.isArray(o.clips);
}

export interface Project {
  format: typeof PROJECT_FORMAT;
  version: 1;
  name: string;
  bpm: number;
  timeSig: [number, number];
  swing: number; // 0..1
  /** Tom geral da música em semitons (frações = cents): muda o tom sem mudar o andamento. */
  transpose?: number;
  channels: Channel[];
  patterns: Pattern[];
  tracks: Track[];
  clips: Clip[];
  mixer: Insert[]; // mixer[0] = master
  loop?: { start: number; end: number } | null;
  /** Lista de áudios do projeto (gravações, importados, variantes), como os patterns. */
  audios?: AudioItem[];
  /** Sessão do Stitcher de versões antigas (hoje fica no canal do Stitcher: Channel.stitch). */
  stitch?: StitchSession | null;
  /** Knobs ligados a Controladores (efeito `follower`). */
  links?: CtlLink[];
  meta: { createdAt: string; source?: string; notes?: string };
}

/** Sessão do Stitcher guardada no projeto. Tempos em segundos, na linha do tempo da costura. */
export interface StitchSession {
  ids: string[]; // áudios da lista
  key: { root: number; scale: string } | null;
  tune: boolean;
  segments: {
    t0: number;
    t1: number;
    take: number;
    target: number | null;
    manual?: boolean;
    piece?: { id: string; start: number; off?: boolean };
  }[];
}

/** Áudio da lista do projeto. `path` é a versão atual; `original` nunca é apagado. */
export interface AudioItem {
  id: string;
  name: string;
  path: string;
  original: string;
  /** Variante criada a partir de outro áudio da lista. */
  variantOf?: string;
  /** Versão editada guardada enquanto as edições estão desativadas (path = original). */
  edited?: string;
  /** Canal de áudio do rack (volume, pan, efeitos, insert). */
  channel?: string;
  /** Gravação do amp: o áudio bruto, sem os pedais (path é a versão processada). */
  raw?: string;
}

export const MIXER_SIZE = 17; // master + 16 inserts

const PALETTE = [
  '#e4a23a', '#5fb3d9', '#9bd16a', '#d9657a', '#b48ce0', '#e0d06a',
  '#6ad6b8', '#e3875a', '#7c95e6', '#c9c9c9',
];
export const color = (i: number) => PALETTE[((i % PALETTE.length) + PALETTE.length) % PALETTE.length];

let counter = 0;
export function uid(prefix = 'x'): string {
  counter = (counter + 1) % 1e6;
  return `${prefix}${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}${counter.toString(36)}`;
}

export function ticksPerBar(p: Pick<Project, 'timeSig'>): number {
  return (PPQ * 4 * p.timeSig[0]) / p.timeSig[1];
}

export function makeInsert(i: number): Insert {
  return {
    id: String(i),
    name: i === 0 ? 'Master' : `Insert ${i}`,
    color: i === 0 ? '#cfcfcf' : color(i - 1),
    volume: 0.8,
    pan: 0,
    mute: false,
    solo: false,
    output: 0,
    effects: [],
  };
}

export function emptyProject(name = 'Sem título'): Project {
  return {
    format: PROJECT_FORMAT,
    version: 1,
    name,
    bpm: 128,
    timeSig: [4, 4],
    swing: 0,
    channels: [],
    patterns: [{ id: uid('p'), name: 'Pattern 1', color: color(0), length: 0, notes: {} }],
    // a playlist mostra tracks infinitas; o projeto só guarda as usadas (criadas no 1º uso)
    tracks: [],
    clips: [],
    mixer: Array.from({ length: MIXER_SIZE }, (_, i) => makeInsert(i)),
    loop: null,
    audios: [],
    meta: { createdAt: new Date().toISOString() },
  };
}

/** Comprimento efetivo do pattern em ticks (arredondado para compassos). */
export function patternLength(p: Project, pat: Pattern): number {
  const bar = ticksPerBar(p);
  if (pat.length > 0) return pat.length * STEP;
  let end = 0;
  for (const list of Object.values(pat.notes)) for (const n of list) end = Math.max(end, n.pos + n.len);
  return Math.max(bar, Math.ceil(end / bar) * bar);
}

export function songLength(p: Project): number {
  // (clipes de qualquer tipo contam)
  let end = 0;
  for (const c of p.clips) end = Math.max(end, c.pos + c.len);
  return end;
}

const NAMES = ['C', 'C#', 'D', 'D#', 'E', 'F', 'F#', 'G', 'G#', 'A', 'A#', 'B'];
export function noteName(key: number): string {
  return `${NAMES[((key % 12) + 12) % 12]}${Math.floor(key / 12) - 1}`;
}

/** Aceita 60, "C4", "c#3", "Db5", "F#-1". */
export function parseNote(v: string | number): number {
  if (typeof v === 'number') return v;
  const m = /^\s*([A-Ga-g])([#b♯♭]*)(-?\d+)\s*$/.exec(v);
  if (!m) {
    const n = Number(v);
    if (Number.isFinite(n)) return n;
    throw new Error(`Nota inválida: ${v}`);
  }
  const base = { C: 0, D: 2, E: 4, F: 5, G: 7, A: 9, B: 11 }[m[1].toUpperCase() as 'C'];
  let acc = 0;
  for (const ch of m[2]) acc += ch === '#' || ch === '♯' ? 1 : -1;
  return (Number(m[3]) + 1) * 12 + base + acc;
}

export function findChannel(p: Project, ref: string): Channel | undefined {
  return p.channels.find((c) => c.id === ref) ?? p.channels.find((c) => c.name.toLowerCase() === ref.toLowerCase());
}
export function findPattern(p: Project, ref: string): Pattern | undefined {
  return p.patterns.find((c) => c.id === ref) ?? p.patterns.find((c) => c.name.toLowerCase() === ref.toLowerCase());
}
