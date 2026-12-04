// Estado da interface: cópia local do projeto sincronizada com o servidor,
// seleção atual, janelas e status ao vivo da engine.

import { useEffect, useReducer } from 'preact/hooks';
import type { Project, AudioItem, Channel } from '../core/model';
import { emptyProject, findPattern, findChannel, parseNote, PPQ, ticksPerBar, songLength, uid } from '../core/model';
import { completeAll, newAudioChannel } from '../core/audiochan';
import { ampSig } from '../core/reamp';
import { applyOps, set, ins, type Op } from '../core/ops';
import type { ActionResult } from '../core/actions';
import * as A from '../core/actions';
import { encodeWav } from '../core/wav';
import type { EngineStatus } from '../core/engine';
import { getPref } from './prefs';
import { foldTake } from '../core/loopfold';
import { renderChain } from '../core/effects';
import type { EffectType, Params } from '../core/model';
import { startMidiRec, finishMidiRec, recNote, midiRecording, midiOnStatus } from './midirec';
import { setPref } from './prefs';
import { audio } from './audio';

export type WindowId = 'rack' | 'piano' | 'playlist' | 'mixer' | 'browser' | 'channel' | 'amp' | 'tune' | 'stitch' | 'autos';

export interface WinState {
  /** Geometria anterior quando a janela está maximizada. */
  max?: { x: number; y: number; w: number; h: number };
  open: boolean;
  x: number;
  y: number;
  w: number;
  h: number;
  z: number;
}

export interface Toast {
  id: number;
  text: string;
  from?: string;
}

/** Layout inicial proporcional à tela (área de trabalho = janela - navegador - barra). */
function defaultLayout(): Record<WindowId, WinState> {
  const W = Math.max(900, window.innerWidth - 240);
  const H = Math.max(480, window.innerHeight - 80); // barra de título + ferramentas
  const rackH = Math.min(340, Math.round(H * 0.42));
  return {
    // recolhido ou não, como estava quando o app fechou
    browser: { open: getPref('browser.open', true), x: 0, y: 0, w: 240, h: 0, z: 1 },
    rack: { open: true, x: 8, y: 8, w: Math.min(720, W * 0.55), h: rackH, z: 3 },
    // A playlist começa maximizada e no fundo; as outras janelas flutuam sobre ela.
    playlist: { open: true, x: 0, y: 0, w: W, h: H, z: 0, max: { x: 8, y: rackH + 16, w: W - 16, h: H - rackH - 24 } } as WinState,
    piano: { open: false, x: 40, y: 40, w: W - 80, h: H - 80, z: 4 },
    mixer: { open: false, x: 30, y: Math.max(8, H - 470), w: Math.min(W - 60, 1200), h: 450, z: 5 },
    channel: { open: false, x: Math.min(W - 480, Math.min(720, W * 0.55) + 16), y: 8, w: 470, h: 440, z: 6 },
    amp: { open: false, x: 40, y: Math.max(8, H - 520), w: Math.min(W - 80, 1040), h: Math.min(H - 16, 500), z: 7 },
    tune: { open: false, x: 30, y: 30, w: Math.min(W - 60, 1100), h: Math.min(H - 60, 560), z: 8 },
    stitch: { open: false, x: 50, y: 50, w: Math.min(W - 100, 1100), h: Math.min(H - 100, 520), z: 9 },
    autos: { open: false, x: 60, y: 40, w: Math.min(W - 120, 980), h: Math.min(H - 80, 520), z: 10 },
  };
}

export const state = {
  project: emptyProject() as Project,
  rev: 0,
  path: null as string | null,
  dirty: false,
  connected: false,
  patternId: null as string | null,
  channelId: null as string | null,
  insert: 1,
  mode: 'pattern' as 'pattern' | 'song',
  snap: 24, // ticks (1 step)
  scaleRoot: 'C',
  scale: 'chromatic',
  toasts: [] as Toast[],
  hint: '' as string,
  /** Tela de carregamento (samples do projeto); null quando pronto. */
  loading: null as null | { done: number; total: number; label: string; pending: number },
  /** Atualizando o app (web/update.ts): a tela de carregamento mostra o download. */
  updating: null as null | { version: string; percent: number; done?: boolean },
  /** O navegador bloqueou o som: falta um clique para ligar. */
  needsClick: false,
  /** Incrementa a cada mudança no projeto: os canvas usam isso para repintar. */
  version: 0,
  /** Muda quando a biblioteca de samples é (re)varrida. */
  libraryVersion: 0,
  /** Agulha seguida pela tela da playlist/piano roll (desligado por padrão). */
  followPlay: getPref('tr.follow', false),
  windows: defaultLayout(),
  /** Área selecionada na playlist (ticks): o play começa nela e o loop fica nela. */
  sel: null as null | { start: number; end: number },
  /** Track escolhida no menu da área selecionada: áudio do amp/Melodify/Stitcher vai para ela. */
  selTrack: null as number | null,
  /** Clipe de automação aberto na Central de Automações. */
  autoClip: null as string | null,
  /**
   * Pincel da playlist (como no FL): o que um clique num espaço vazio coloca. null = o
   * pattern selecionado; senão um áudio (o último clipe de áudio clicado ou o áudio
   * escolhido na lista), com o mesmo trecho do arquivo.
   */
  brush: null as null | { sample: string; startSec: number; len: number; gain?: number; insert?: number; name: string },
  loopOn: getPref('tr.loop', false),
  metronome: getPref('tr.metronome', false),
  countIn: getPref('tr.countIn', true),
  /** Contagem das ferramentas (Melodify, Stitcher), que não usam a música: tempos que faltam. */
  countdown: 0,
};

const listeners = new Set<() => void>();
const liveListeners = new Set<(s: EngineStatus) => void>();
let scheduled = false;

let browserOpen: boolean | null = null;
export function emit() {
  // lembra se o navegador estava recolhido
  if (state.windows.browser.open !== browserOpen) {
    if (browserOpen !== null) setPref('browser.open', state.windows.browser.open);
    browserOpen = state.windows.browser.open;
  }
  if (scheduled) return;
  scheduled = true;
  queueMicrotask(() => {
    scheduled = false;
    for (const l of listeners) l();
  });
}

/** Avisado a cada mudança de estado (fora de componentes). */
export function onState(fn: () => void) {
  listeners.add(fn);
  return () => void listeners.delete(fn);
}
/** Avisado quando a conexão com o servidor abre (inclusive ao reconectar). */
const connectHooks = new Set<() => void>();
export function onConnect(fn: () => void) {
  connectHooks.add(fn);
  return () => void connectHooks.delete(fn);
}
/** Manda uma mensagem ao servidor pelo WebSocket (sem resposta). */
export function sendServer(m: unknown) {
  send(m);
}

export function useApp() {
  const [, force] = useReducer((x: number) => x + 1, 0);
  useEffect(() => {
    const l = () => force(undefined);
    listeners.add(l);
    return () => void listeners.delete(l);
  }, []);
  return state;
}

export function onLive(fn: (s: EngineStatus) => void) {
  liveListeners.add(fn);
  return () => void liveListeners.delete(fn);
}
audio.getProject = () => state.project;
// a engine zerou um trecho com som inválido em vez de ficar muda (antes só o stop duplo resolvia)
let lastFaultToast = 0;
audio.onFault = () => {
  if (performance.now() - lastFaultToast < 30000) return;
  lastFaultToast = performance.now();
  toast('Som recuperado de uma falha (anotada para correção)');
};
audio.onStatus = (s) => {
  for (const l of liveListeners) l(s);
  midiOnStatus(s);
  if (!s.playing && playingFlag) {
    playingFlag = false;
    emit();
  }
  if (!s.playing) {
    reloadIfIdle();
    restartIfIdle();
  }
};
let playingFlag = false;

// ---------------------------------------------------------------- versão da interface

/** Script principal desta página (o nome muda a cada build). */
const myBuild = ([...document.querySelectorAll('script[type=module]')] as HTMLScriptElement[]).map((x) => /assets\/index-[^"']+\.js/.exec(x.src)?.[0]).find(Boolean) ?? '';
let reloadPending = false;
/** O servidor tem uma interface mais nova (foi atualizado): recarrega — mas nunca no meio de uma gravação. */
function checkBuild() {
  if (!myBuild) return; // modo de desenvolvimento (vite)
  fetch('/api/build')
    .then((r) => r.json())
    .then((d) => {
      if (d.serverStale) {
        serverStale = true;
        restartIfIdle();
      }
      if (!d.build || d.build === myBuild) return;
      reloadPending = true;
      reloadIfIdle();
    })
    .catch(() => {});
}
let serverStale = false;
let staleWarned = false;
/**
 * O servidor ficou com código antigo (o app foi atualizado depois de aberto): a interface
 * nova pode pedir coisas que ele não tem. No app (Electron) reinicia sozinho quando nada
 * está tocando/gravando; no navegador, ou se o servidor não é do app, só avisa.
 */
function restartIfIdle() {
  if (!serverStale || audio.status.playing || audio.recording || audio.capturing) return;
  const w = (window as unknown as { mlabsWindow?: { relaunch?: () => Promise<boolean> } }).mlabsWindow;
  if (w?.relaunch && !staleWarned) {
    staleWarned = true;
    toast('Music Labs atualizado: reiniciando para terminar a atualização…');
    setTimeout(
      () =>
        w.relaunch!().then((ok) => {
          if (!ok) toast('O servidor do Music Labs está desatualizado (foi aberto por outro programa): feche-o e abra o app de novo.');
        }),
      1200,
    );
  } else if (!staleWarned) {
    staleWarned = true;
    toast('O servidor do Music Labs foi atualizado: reinicie-o para pegar a versão nova.');
  }
}

function reloadIfIdle() {
  if (!reloadPending) return;
  if (audio.status.playing || audio.recording || audio.capturing) return; // tenta de novo ao parar
  toast('Versão nova do Music Labs: recarregando…');
  setTimeout(() => location.reload(), 600);
  reloadPending = false;
}
setInterval(checkBuild, 15000);

// ---------------------------------------------------------------- servidor

const clientId = Math.random().toString(36).slice(2);
let ws: WebSocket | null = null;

function connect() {
  const proto = location.protocol === 'https:' ? 'wss' : 'ws';
  ws = new WebSocket(`${proto}://${location.host}/ws?client=${clientId}`);
  ws.onopen = () => {
    state.connected = true;
    emit();
    checkBuild();
    for (const f of connectHooks) f();
  };
  ws.onclose = () => {
    state.connected = false;
    emit();
    setTimeout(connect, 1000);
  };
  ws.onmessage = (e) => {
    const m = JSON.parse(e.data);
    switch (m.type) {
      case 'project':
        state.project = m.project;
        state.rev = m.rev;
        state.path = m.path;
        state.dirty = m.dirty;
        state.version++;
        fixSelection();
        prepareAudio();
        emit();
        break;
      case 'ops':
        try {
          state.project = applyOps(state.project, m.ops);
          audio.applyOps(m.ops, state.project);
        } catch (err) {
          console.warn('ops fora de sincronia, recarregando', err);
          fetch('/api/project').then((r) => r.json()).then((d) => {
            state.project = d.project;
            state.version++;
            audio.setProject(state.project);
            emit();
          });
        }
        state.rev = m.rev;
        state.dirty = true;
        state.version++;
        fixSelection();
        emit();
        break;
      case 'toast':
        toast(m.text, m.from);
        break;
      case 'library':
        state.libraryVersion++;
        emit();
        break;
      case 'error':
        toast(`Erro: ${m.error}`);
        break;
      case 'transport':
        remoteTransport(m);
        break;
      case 'preview':
        remotePreview(m);
        break;
      case 'audio-reset':
        // o servidor ouviu a placa em zero com a página tocando: religa a saída do navegador
        void audio.recoverOutput(m.attempt ?? 1);
        break;
      case 'diag':
        // diagnóstico remoto (Claude): devolve o retrato do áudio sem mexer em nada
        fetch('/api/diag/result', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ id: m.id, diag: audio.diag() }) }).catch(() => {});
        break;
      case 'ui':
        remoteUi(m);
        break;
    }
  };
}
connect();

function send(m: unknown) {
  if (ws && ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify(m));
}

function fixSelection() {
  const p = state.project;
  if (!state.patternId || !p.patterns.some((x) => x.id === state.patternId)) state.patternId = p.patterns[0]?.id ?? null;
  if (state.channelId && !p.channels.some((c) => c.id === state.channelId)) state.channelId = null;
  if (!state.channelId) state.channelId = p.channels[0]?.id ?? null;
  if (state.insert >= p.mixer.length) state.insert = 0;
}

// Status para o MCP saber o que está tocando.
setInterval(() => {
  const s = audio.status;
  const bar = ticksPerBar(state.project);
  send({
    type: 'status',
    status: {
      playing: s.playing,
      mode: s.mode,
      bar: Math.floor(s.tick / bar) + 1,
      patternId: s.patternId,
      pattern: state.project.patterns.find((x) => x.id === state.patternId)?.name,
      channel: state.project.channels.find((c) => c.id === state.channelId)?.name,
      audioRunning: audio.running,
      recording: audio.recording || midiRecording() || undefined,
      selection: state.sel ? [state.sel.start / bar + 1, state.sel.end / bar] : null,
      loop: state.loopOn,
      metronome: state.metronome,
      countIn: state.countIn,
      follow: state.followPlay,
      windows: (Object.keys(state.windows) as WindowId[]).filter((w) => state.windows[w].open),
      automationOpen: state.autoClip ?? undefined,
      bpmNow: s.bpm,
      // pico do que a página manda para a saída (vigia da saída no servidor)
      graphDb: s.playing ? audio.graphPeakDb() : undefined,
    },
  });
}, 1000);

// ---------------------------------------------------------------- edição

/** Aplica ops localmente (resposta imediata) e envia ao servidor. */
export function edit(ops: Op[], label?: string) {
  if (!ops.length) return;
  try {
    let next = applyOps(state.project, ops);
    // áudio novo vira canal do rack (com pattern-grupo e insert); tracks usadas passam a existir
    const extra = completeAll(next, applyOps);
    if (extra.ops.length) {
      next = extra.project;
      ops = [...ops, ...extra.ops];
    }
    state.project = next;
  } catch (e) {
    toast(`Erro: ${(e as Error).message}`);
    return;
  }
  state.dirty = true;
  state.version++;
  fixSelection();
  audio.applyOps(ops, state.project);
  send({ type: 'ops', ops, label });
  emit();
}

/** Mudança local sem enviar (durante arrasto de knob); confirme depois com edit(). */
export function previewEdit(ops: Op[]) {
  try {
    state.project = applyOps(state.project, ops);
  } catch {
    return;
  }
  state.version++;
  audio.applyOps(ops, state.project);
  emit();
}

/** Roda uma ação de alto nível do core e devolve o resultado. */
export function act<A>(fn: (p: Project, a: A) => ActionResult, args: A): any {
  try {
    const r = fn(state.project, args);
    edit(r.ops);
    return r.result;
  } catch (e) {
    toast(`Erro: ${(e as Error).message}`);
    return null;
  }
}

export const undo = () => send({ type: 'undo' });
export const redo = () => send({ type: 'redo' });

export async function api(method: 'GET' | 'POST', path: string, body?: unknown) {
  const r = await fetch(path, { method, headers: body ? { 'content-type': 'application/json' } : undefined, body: body ? JSON.stringify(body) : undefined });
  const d = await r.json();
  if (!r.ok) throw new Error(d.error ?? r.statusText);
  return d;
}

let toastId = 0;
export function toast(text: string, from?: string) {
  const t = { id: ++toastId, text, from };
  state.toasts = [...state.toasts.slice(-4), t];
  emit();
  setTimeout(() => {
    state.toasts = state.toasts.filter((x) => x !== t);
    emit();
  }, from === 'mcp' ? 6000 : 3500);
}

// ---------------------------------------------------------------- janelas

let zTop = 10;
/** Playlist maximizada funciona como fundo: clicar nela não a traz para a frente. */
const isBackground = (id: WindowId) => id === 'playlist' && !!state.windows.playlist.max;

export function openWindow(id: WindowId, toggle = false) {
  const w = state.windows[id];
  if (toggle && w.open && (w.z === zTop || isBackground(id))) w.open = false;
  else {
    w.open = true;
    if (!isBackground(id)) w.z = ++zTop;
  }
  emit();
}
export function focusWindow(id: WindowId, force = false) {
  if (isBackground(id) && !force) return;
  // a playlist maximizada volta para o fundo quando outra janela ganha o foco
  if (id !== 'playlist' && isBackground('playlist') && state.windows.playlist.z !== 0) state.windows.playlist.z = 0;
  if (state.windows[id].z !== zTop) {
    state.windows[id].z = ++zTop;
    emit();
  }
}
/** Tab: traz para a frente a próxima janela aberta (Shift+Tab: a anterior). */
export function cycleWindows(back = false) {
  const order: WindowId[] = ['playlist', 'rack', 'piano', 'mixer', 'channel', 'amp', 'tune', 'stitch', 'autos'];
  const open = order.filter((id) => state.windows[id].open);
  if (!open.length) return;
  const top = open.reduce((a, b) => (state.windows[b].z > state.windows[a].z ? b : a));
  const i = open.indexOf(top);
  const next = open[(i + (back ? open.length - 1 : 1)) % open.length];
  focusWindow(next, true);
  setHint(`Janela: ${{ playlist: 'Playlist', rack: 'Rack de canais', piano: 'Piano roll', mixer: 'Mixer', channel: 'Canal' }[next as 'rack']}`);
}
/**
 * Encaixa as janelas na área de trabalho real: as maximizadas ocupam tudo e as
 * outras são puxadas para dentro (e encolhidas) se ficarem fora. Chamado quando
 * a área muda de tamanho (janela do app, navegador lateral aberto/fechado).
 */
export function fitWindows(W: number, H: number) {
  if (!W || !H) return;
  for (const w of Object.values(state.windows)) {
    if (w.h === 0) continue; // navegador lateral não é janela flutuante
    if (w.max) Object.assign(w, { x: 0, y: 0, w: W, h: H });
    else {
      w.w = Math.min(w.w, W);
      w.h = Math.min(w.h, H);
      w.x = Math.max(0, Math.min(w.x, W - w.w));
      w.y = Math.max(0, Math.min(w.y, H - w.h));
    }
  }
  emit();
}
export function closeWindow(id: WindowId) {
  state.windows[id].open = false;
  emit();
}

// ---------------------------------------------------------------- transporte

export function play(mode = state.mode) {
  state.mode = mode;
  playingFlag = true;
  // com uma área selecionada, a música começa no início dela
  audio.play(mode, state.patternId, mode === 'song' && state.sel ? state.sel.start : undefined);
  emit();
}

// ---------------------------------------------------------------- área selecionada, loop, metrônomo, contagem

export function setSelection(sel: { start: number; end: number } | null) {
  const next = sel && sel.end > sel.start ? sel : null;
  if (!next || !state.sel || next.start !== state.sel.start || next.end !== state.sel.end) state.selTrack = null;
  state.sel = next;
  audio.transport({ region: state.sel ? [state.sel.start, state.sel.end] : null });
  emit();
}
export function toggleLoop() {
  state.loopOn = !state.loopOn;
  setPref('tr.loop', state.loopOn);
  audio.transport({ loopOn: state.loopOn });
  emit();
}
export function toggleMetronome() {
  state.metronome = !state.metronome;
  setPref('tr.metronome', state.metronome);
  audio.transport({ metronome: state.metronome });
  emit();
}
export function toggleFollow(on = !state.followPlay) {
  state.followPlay = on;
  setPref('tr.follow', on);
  emit();
}
export function toggleCountIn() {
  state.countIn = !state.countIn;
  setPref('tr.countIn', state.countIn);
  emit();
}
audio.transport({ loopOn: state.loopOn, metronome: state.metronome });
audio.recLatencyMs = getPref<number | null>('rec.latencyMs', null);

/** Contagem de 4 tempos (se ligada) antes de gravar nas ferramentas que não tocam a música. */
export async function countInIfOn() {
  if (!state.countIn) return;
  await audio.countInClicks(4, state.project.bpm, (n) => {
    state.countdown = n;
    emit();
  });
}
audio.onLive = recNote;

/** Gravar notas e automações (o REC geral): toca a música a partir da seleção/posição. */
function toggleMidiRecord() {
  if (midiRecording()) return stop();
  const p = state.project;
  const start = state.sel ? state.sel.start : audio.status.mode === 'song' ? Math.max(0, Math.floor(audio.status.tick)) : 0;
  // loop só com uma área selecionada; sem área, grava sem fim (não volta no fim da música)
  const region: [number, number] | null = state.loopOn && state.sel ? [state.sel.start, state.sel.end] : null;
  audio.transport({ endless: true });
  startMidiRec(start, region);
  state.mode = 'song';
  playingFlag = true;
  audio.play('song', state.patternId, start, state.countIn ? 4 : 0);
  const ch = p.channels.find((c) => c.id === state.channelId);
  toast(`Gravando notas${ch ? ` (${ch.name})` : ''} e automações${state.countIn ? ' · contagem de 4 tempos' : ''} — Espaço ou ■ para parar`);
  emit();
}
/** Parar: a primeira vez para a música; parado, corta também as caudas (reverb, eco, notas soltas). */
export function stop() {
  if (midiRecording()) {
    const tps = (state.project.bpm * PPQ) / 60;
    finishMidiRec(audio.status.tick + ((performance.now() - audio.statusAt) / 1000) * tps);
  } else if (!audio.status.playing && !audio.recording) {
    // parado: corta as caudas e também volta a agulha ao começo
    audio.post({ type: 'panic' });
    audio.stop();
    return;
  }
  audio.stop();
  audio.transport({ endless: false });
  audio.status = { ...audio.status, playing: false, countIn: 0 }; // a interface reage já, sem esperar a engine
  playingFlag = false;
  if (audio.recording) finishRecording();
  emit();
}
export function togglePlay() {
  if (audio.status.playing || audio.recording || midiRecording()) stop();
  else play();
}

/** Gravação pelo amp: entrada crua + cadeia para reaplicar em alta qualidade. */
export interface AmpTake {
  chain: { id: string; type: EffectType; enabled: boolean; mix: number; params: Params }[];
  inGainDb: number;
  outGainDb: number;
  pick: 'stereo' | 'left' | 'right';
  smart: { marginDb: number; holdSec: number; thresholdDb: number; deviceId?: string } | null;
  /** Canal Amp do rack que está gravando: a gravação fica nele (vira o amp ligado ao áudio). */
  channel?: string;
}
let ampTake: AmpTake | null = null;
let recDone: ((clipIds: string[]) => void) | null = null;

/** Configuração da gravação inteligente (a mesma do amp). */
export function smartConfig() {
  const a = getPref<{ smart?: boolean; thresholdDb?: number; marginDb?: number; holdSec?: number }>('amp', {});
  return { marginDb: a.marginDb ?? 10, holdSec: a.holdSec ?? 1.5, thresholdDb: a.thresholdDb ?? -45 };
}

/** Gravar: toca a música em modo song a partir da posição atual e captura a entrada. */
export async function toggleRecord(fromAmp: AmpTake | null = null, extra: { smart?: boolean; onDone?: (clipIds: string[]) => void; audio?: boolean } = {}) {
  if (audio.recording || midiRecording()) return stop();
  // o REC geral grava notas e automações; áudio (voz, guitarra) fica com o amp e as ferramentas
  if (!fromAmp && !extra.audio && !extra.smart) return toggleMidiRecord();
  const countBeats = state.countIn ? 4 : 0;
  // como no REC geral: começa na área selecionada (ou onde a agulha está)
  const start = state.sel ? state.sel.start : audio.status.mode === 'song' ? Math.max(0, Math.floor(audio.status.tick)) : 0;
  try {
    recLoop = null;
    const track =
      state.sel && state.selTrack !== null ? freeTrackFrom(state.selTrack, start, state.sel.end - start) : A.freeTrack(state.project, start, 1e12);
    if (fromAmp) {
      const stream = audio.ampStream;
      if (!stream) throw new Error('o amp está desligado');
      recBaseTrack = track;
      recLoop = state.loopOn && state.sel ? [state.sel.start, state.sel.end] : null;
      liveTakes.clear();
      // com loop, cada volta vira um take que entra na playlist assim que fecha (e toca na próxima volta)
      const p = state.project;
      // loop só com uma área selecionada; sem área, a gravação segue sem fim (não volta no fim da música)
      const loop: [number, number] | null = state.loopOn && state.sel ? [state.sel.start, state.sel.end] : null;
      void p;
      audio.transport({ endless: true });
      await audio.startRecording(start, track, { stream, channels: fromAmp.pick, gainDb: fromAmp.inGainDb, smart: fromAmp.smart ?? undefined, countInSec: (countBeats * 60) / state.project.bpm, loop, onTakeClosed: placeLiveTake });
    } else {
      const deviceId = getPref<string>('rec.device', '') || undefined;
      await audio.startRecording(start, track, { deviceId, channels: getPref('rec.channels', 'stereo'), smart: extra.smart ? { ...smartConfig(), deviceId } : undefined });
    }
    ampTake = fromAmp;
    recDone = extra.onDone ?? null;
  } catch (e) {
    toast(`Não consegui acessar a entrada de áudio: ${(e as Error).message}`);
    return;
  }
  state.mode = 'song';
  playingFlag = true;
  audio.play('song', state.patternId, start, countBeats);
  toast(fromAmp?.smart || extra.smart ? 'Gravação inteligente: toque quando quiser, cada trecho vira um clipe (■ para parar)' : 'Gravando… (Espaço ou ■ para parar)');
  emit();
}

/** A playlist registra aqui como desenhar a onda de um take que ainda não tem arquivo. */
export let livePeaks: (path: string, L: Float32Array, sr: number) => void = () => {};
export const setLivePeaksHandler = (fn: typeof livePeaks) => void (livePeaks = fn);

/** Takes já colocados na playlist durante a gravação (prévia "live:"), por índice do take: um clipe por pedaço. */
const liveTakes = new Map<number, string[]>();
let recBaseTrack = 0;
/** Área do loop da gravação do amp (nada passa do fim dela: o que sobra volta ao início). */
let recLoop: [number, number] | null = null;

/** Primeira track, a partir de `from`, sem nada no trecho [pos, pos+len). */
export function freeTrackFrom(from: number, pos: number, len: number) {
  const p = state.project;
  for (let t = from; ; t++) if (!p.clips.some((c) => c.track === t && c.pos < pos + len && c.pos + c.len > pos)) return t;
}

/**
 * Um take acabou de fechar (fim de uma volta do loop, ou pausa na gravação
 * inteligente): entra já na playlist numa versão rápida, para tocar na próxima volta.
 */
function placeLiveTake(k: number) {
  const a = audio.takeAudio(k);
  if (!a || a.L.length < a.sr * 0.08) return;
  const amp = ampTake;
  const [L, R] = amp ? renderChain(a.sr, amp.chain, a.L, a.R, { bpm: state.project.bpm, outGainDb: amp.outGainDb, tailSec: 0, hq: false }) : [a.L, a.R];
  const path = `live:${uid('take')}`;
  audio.postLiveSample(path, a.sr, [L, R]);
  livePeaks(path, L, a.sr);
  const tps = (state.project.bpm * PPQ) / 60;
  const ids: string[] = [];
  for (const pc of foldTake(a.tick, L.length, a.sr, tps, recLoop)) {
    const len = Math.max(1, Math.round(((pc.b - pc.a) / a.sr) * tps));
    const track = freeTrackFrom(recBaseTrack, pc.tick, len);
    const r = act(A.addAudioClip, { sample: path, bar: 1, beat: pc.tick / PPQ, track: track + 1, startSec: pc.a / a.sr, lengthSec: (pc.b - pc.a) / a.sr });
    if (r) ids.push((r as { clip: string }).clip);
  }
  if (ids.length) liveTakes.set(k, ids);
}

async function finishRecording() {
  const r = audio.stopRecording();
  const amp = ampTake;
  ampTake = null;
  const done = recDone;
  recDone = null;
  const live = new Map(liveTakes);
  liveTakes.clear();
  const loop = recLoop;
  const ids: string[] = [];
  emit();
  if (!r) return;
  const exists = (id: string) => state.project.clips.some((c) => c.id === id);
  // take cuja prévia você apagou inteira durante a gravação não volta
  const takes = r.takes.filter((t) => t.L.length >= r.sr * 0.08 && !(live.has(t.k) && !live.get(t.k)!.some(exists)));
  if (!takes.length) {
    if (amp?.smart) toast('Nada foi tocado: nenhum clipe criado');
    return;
  }
  if (amp) toast(`Aplicando os efeitos em alta qualidade (${takes.length} ${takes.length > 1 ? 'takes' : 'take'})…`);
  let placed = 0;
  // todos os takes desta gravação vão para um canal só no rack (com a cadeia do amp, para reamp):
  // o canal Amp que gravou (ele passa a ser o amp ligado a este áudio) ou um canal novo
  const own = amp?.channel ? state.project.channels.find((c) => c.id === amp.channel && c.type === 'audio') : undefined;
  const base = amp ? 'Guitarra' : 'Gravação';
  const taken = new Set([...state.project.channels.map((c) => c.name), ...(state.project.audios ?? []).map((a) => a.name)]);
  let num = 1;
  while (taken.has(`${base} ${num}`)) num++;
  const sessionName = own?.name ?? `${base} ${num}`;
  let session: string | null = null;
  const uploadWav = async (L: Float32Array, R: Float32Array) => {
    const res = await fetch(`/api/recording?name=${encodeURIComponent(state.project.name)}`, { method: 'POST', headers: { 'content-type': 'audio/wav' }, body: new Blob([encodeWav(L, R, r.sr, 24) as BlobPart], { type: 'audio/wav' }) });
    const d = await res.json();
    if (!res.ok) throw new Error(d.error);
    return d.path as string;
  };
  const tps = (state.project.bpm * PPQ) / 60;
  for (const t of takes) {
    try {
      // o retorno usou a cadeia leve; aqui ela roda de novo, sobreamostrada
      let [L, R] = amp ? renderChain(r.sr, amp.chain, t.L, t.R, { bpm: state.project.bpm, outGainDb: amp.outGainDb, tailSec: 2.5 }) : [t.L, t.R];
      const liveIds = live.get(t.k) ?? [];
      const pieces = foldTake(t.tick, t.L.length, r.sr, tps, loop);
      // a cauda dos efeitos fica no último pedaço: até o fim da área (loop) ou até o próximo clipe da track
      const last = pieces[pieces.length - 1];
      const lastClip = liveIds.length ? state.project.clips.find((c) => c.id === liveIds[pieces.length - 1]) : undefined;
      const lastTick = lastClip ? lastClip.pos : last.tick;
      const lastTrack = lastClip ? lastClip.track : freeTrackFrom(recBaseTrack, last.tick, Math.max(1, Math.round(((last.b - last.a) / r.sr) * tps)));
      const frameAt = (tick: number) => last.a + Math.floor(((tick - lastTick) / tps) * r.sr);
      let max = L.length;
      const next = state.project.clips.filter((c) => c.track === lastTrack && !liveIds.includes(c.id) && c.pos >= lastTick + 1).sort((x, y) => x.pos - y.pos)[0];
      if (next) max = Math.min(max, Math.max(last.b, frameAt(next.pos)));
      if (loop) max = Math.min(max, Math.max(last.b, frameAt(loop[1])));
      if (L.length > max) {
        L = L.slice(0, max);
        R = R.slice(0, max);
        const fade = Math.min(max - last.b, Math.round(0.03 * r.sr));
        for (let i = 0; i < fade; i++) {
          const g = i / fade;
          L[max - 1 - i] *= g;
          R[max - 1 - i] *= g;
        }
      }
      last.b = L.length;
      const d = { path: await uploadWav(L, R) };
      // amp: o bruto também (sem os pedais), para mudar os efeitos depois
      const raw = amp ? await uploadWav(t.L, t.R) : undefined;
      if (!session) {
        const ac = amp ? { amp: { chain: JSON.parse(JSON.stringify(amp.chain)), outGainDb: amp.outGainDb } } : {};
        if (ac.amp) (ac.amp as NonNullable<Channel['amp']>).sig = ampSig(ac.amp);
        if (own && state.project.channels.some((c) => c.id === own.id)) {
          edit([set(['channels', own.id, 'params', 'sample'], d.path), ...(ac.amp ? [set(['channels', own.id, 'amp'], ac.amp)] : [])], 'Gravação');
          session = own.id;
        } else {
          const nc = newAudioChannel(state.project, sessionName, d.path, { ...ac, ...(amp ? { tool: 'amp' as const } : {}) });
          edit(nc.ops, 'Gravação');
          session = nc.id;
        }
      }
      const itemName = takes.length > 1 ? `${sessionName}.${placed + 1}` : sessionName;
      edit([ins(['audios'], { id: uid('au'), name: itemName, path: d.path, original: d.path, channel: session, ...(raw ? { raw } : {}) } satisfies AudioItem)]);
      pieces.forEach((pc, i) => {
        const lenTicks = Math.max(1, Math.round(((pc.b - pc.a) / r.sr) * tps));
        const id = liveIds[i];
        const clip = id ? state.project.clips.find((c) => c.id === id) : undefined;
        if (id && !clip) return; // este pedaço foi apagado durante a gravação
        if (clip) {
          // a prévia vira o arquivo em alta qualidade, no mesmo lugar (mesmo que você tenha movido)
          edit([set(['clips', clip.id, 'sample'], d.path), set(['clips', clip.id, 'channel'], session), set(['clips', clip.id, 'startSec'], pc.a / r.sr), set(['clips', clip.id, 'len'], lenTicks)]);
          ids.push(clip.id);
        } else {
          const track = freeTrackFrom(recBaseTrack, pc.tick, lenTicks); // depois dos pedaços já colocados
          const result = act(A.addAudioClip, { sample: d.path, bar: 1, beat: pc.tick / PPQ, track: track + 1, startSec: pc.a / r.sr, lengthSec: (pc.b - pc.a) / r.sr });
          if (result) ids.push((result as { clip: string }).clip);
        }
      });
      placed++;
    } catch (e) {
      toast(`Erro ao salvar a gravação: ${(e as Error).message}`);
    }
  }
  if (ids.length) done?.(ids);
  if (placed) toast(placed > 1 ? `${placed} takes gravados e colocados na playlist` : `Gravação colocada na playlist (${(takes[0].L.length / r.sr).toFixed(1)} s)`);
}
export function setMode(mode: 'pattern' | 'song') {
  state.mode = mode;
  audio.post({ type: 'mode', mode, patternId: state.patternId });
  emit();
}
/** Escolhe um áudio como pincel da playlist (null volta para o pattern selecionado). */
export function setBrush(b: typeof state.brush) {
  state.brush = b;
  emit();
}
export function selectPattern(id: string) {
  state.patternId = id;
  state.brush = null;
  audio.post({ type: 'pattern', patternId: id });
  emit();
}
export function selectChannel(id: string) {
  state.channelId = id;
  emit();
}

/** Comandos do Claude (MCP) para a interface: área, loop, janelas, seleção... */
/** Ferramentas (amp, Melodify, Stitcher) abrem no canal delas (web/tools.ts registra). */
let toolHook: ((w: WindowId) => boolean) | null = null;
export const setToolHook = (fn: (w: WindowId) => boolean) => void (toolHook = fn);

function remoteUi(m: {
  select?: [number, number] | null;
  loop?: boolean;
  metronome?: boolean;
  countIn?: boolean;
  follow?: boolean;
  mode?: 'pattern' | 'song';
  seekBar?: number;
  open?: WindowId | WindowId[];
  close?: WindowId | WindowId[];
  pattern?: string;
  channel?: string;
  automation?: string;
  message?: string;
}) {
  const bar = ticksPerBar(state.project);
  if (m.select !== undefined) setSelection(m.select ? { start: Math.round((m.select[0] - 1) * bar), end: Math.round(m.select[1] * bar) } : null);
  if (m.loop !== undefined && m.loop !== state.loopOn) toggleLoop();
  if (m.metronome !== undefined && m.metronome !== state.metronome) toggleMetronome();
  if (m.countIn !== undefined && m.countIn !== state.countIn) toggleCountIn();
  if (m.follow !== undefined) toggleFollow(m.follow);
  if (m.mode) setMode(m.mode);
  if (m.pattern) {
    const pat = findPattern(state.project, m.pattern);
    if (pat) selectPattern(pat.id);
  }
  if (m.channel) {
    const ch = findChannel(state.project, m.channel);
    if (ch) selectChannel(ch.id);
  }
  if (m.seekBar !== undefined) audio.seek(Math.max(0, Math.round((m.seekBar - 1) * bar)));
  for (const w of [m.close ?? []].flat()) if (state.windows[w]) closeWindow(w);
  for (const w of [m.open ?? []].flat()) if (state.windows[w] && !toolHook?.(w)) openWindow(w);
  if (m.automation) {
    state.autoClip = m.automation;
    openWindow('autos');
  }
  if (m.message) toast(m.message, 'mcp');
  emit();
}

function remoteTransport(m: { action: string; mode?: 'pattern' | 'song'; pattern?: string; bar?: number }) {
  if (m.pattern) {
    const pat = findPattern(state.project, m.pattern);
    if (pat) selectPattern(pat.id);
  }
  if (m.action === 'stop') return stop();
  const mode = m.mode ?? state.mode;
  state.mode = mode;
  playingFlag = true;
  const tick = m.bar ? (m.bar - 1) * ticksPerBar(state.project) : undefined;
  audio.play(mode, state.patternId, tick);
  if (!audio.running) toast('O Claude pediu para tocar: clique em qualquer lugar para liberar o áudio.', 'mcp');
  emit();
}

function remotePreview(m: { channel: string; notes: { note: string | number; start: number | string; length?: number; velocity?: number }[] }) {
  const ch = findChannel(state.project, m.channel);
  if (!ch) return;
  const bpm = state.project.bpm;
  for (const n of m.notes) {
    let key = 60;
    try {
      key = parseNote(n.note);
    } catch {
      continue;
    }
    const startBeats = typeof n.start === 'number' ? n.start : Number(n.start) || 0;
    setTimeout(() => audio.liveOn(ch.id, key, n.velocity ?? 0.8, Math.round((n.length ?? 0.5) * PPQ)), (startBeats * 60000) / bpm);
  }
}

// Áudio só liga após gesto do usuário (política do navegador).
/**
 * Prepara a engine, carrega os samples do projeto atrás da tela de
 * carregamento e liga o som no fim. Se o navegador exigir um clique para
 * tocar, a tela pede esse clique uma vez.
 */
let preparing: Promise<void> | null = null;
let firstLoad = true;
async function prepareAudio() {
  if (preparing) await preparing;
  preparing = (async () => {
    await audio.init();
    audio.setProject(state.project);
    // undo/redo e projetos sem samples novos não mostram a tela
    if (audio.pending || firstLoad) {
      audio.progress.done = audio.progress.total = 0;
      state.loading = { done: 0, total: 0, label: '', pending: audio.pending };
      emit();
      await audio.idle();
    }
    firstLoad = false;
    const ok = await audio.resume();
    state.loading = null;
    state.needsClick = !ok;
    emit();
  })();
  await preparing;
  preparing = null;
}
audio.onProgress = () => {
  if (!state.loading) return;
  state.loading = { ...audio.progress, pending: audio.pending };
  emit();
};

const unlock = () => {
  if (audio.running) return;
  audio.resume().then((ok) => {
    if (ok && state.needsClick) {
      state.needsClick = false;
      emit();
    }
  });
};
window.addEventListener('pointerdown', unlock);
window.addEventListener('keydown', unlock);

// Barra de dicas: assinatura própria, para passar o mouse não redesenhar o app.
const hintListeners = new Set<() => void>();
export function setHint(h: string) {
  if (h === state.hint) return;
  state.hint = h;
  for (const l of hintListeners) l();
}
export function useHint() {
  const [, force] = useReducer((x: number) => x + 1, 0);
  useEffect(() => {
    const l = () => force(undefined);
    hintListeners.add(l);
    return () => void hintListeners.delete(l);
  }, []);
  return state.hint;
}
function hintFrom(target: EventTarget | null) {
  const el = (target as HTMLElement)?.closest?.('[data-hint], [title]') as HTMLElement | null;
  setHint(el?.getAttribute('data-hint') ?? el?.getAttribute('title') ?? '');
}
window.addEventListener('pointerover', (e) => hintFrom(e.target));
// Depois de um arraste (captura do ponteiro) o pointerover não vem de novo: a dica do canvas
// ficava valendo fora dele e virava um balão enorme. No movimento, fora de canvas (que põem
// dicas dinâmicas com setHint), a dica é recalculada pelo que está sob o mouse.
window.addEventListener('pointermove', (e) => {
  if (e.buttons || e.target instanceof HTMLCanvasElement) return;
  hintFrom(e.target);
});
