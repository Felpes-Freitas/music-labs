// Vigia da saída de áudio (Linux/PipeWire). Às vezes a saída do Chromium/Electron passa a
// entregar só zeros à placa enquanto a página continua tocando normalmente (a engine e o
// analisador depois dela mostram som). A página não consegue ver isso; o servidor consegue:
// enquanto a interface toca, ele ouve o monitor da placa onde o stream do app está ligado
// (pw-record, 8 kHz mono). Página com som + placa em zero por mais de 1,5 s → pede à interface
// para reiniciar a saída.

import { spawn, execFile, type ChildProcess } from 'node:child_process';

const APP = 'MusicLabs';
let proc: ChildProcess | null = null;
let procStart = 0;
let lastNonZero = 0;
let lastData = 0;
let signalSince = 0;
let lastTrigger = 0;
let idleTimer: NodeJS.Timeout | null = null;
let disabled = false;
let capturedSink = '';

/** Stream do app no sistema: sink (id do PipeWire) onde está ligado e se o usuário o silenciou. */
function appStream(): Promise<{ sink: string; silenced: boolean } | null> {
  return new Promise((ok) => {
    execFile('pactl', ['list', 'sink-inputs'], { timeout: 2000, env: { ...process.env, LC_ALL: 'C' } }, (err, out) => {
      if (err) return ok(null);
      for (const block of out.split(/\n(?=Sink Input #)/)) {
        if (!block.includes(`application.name = "${APP}"`)) continue;
        const sink = /\n\s*Sink: (\d+)/.exec(block)?.[1];
        // mudo ou volume 0 no mixer do sistema: o zero na placa é de propósito
        const silenced = /\n\s*Mute: yes/.test(block) || /\n\s*Volume:[^\n]*\/\s+0%/.test(block);
        return ok(sink ? { sink, silenced } : null);
      }
      ok(null);
    });
  });
}

async function startCapture() {
  if (proc || disabled) return;
  const sink = (await appStream())?.sink;
  if (!sink || proc) return;
  capturedSink = sink;
  const p = spawn('pw-record', ['-P', 'stream.capture.sink=true', '--target', sink, '--format', 's16', '--rate', '8000', '--channels', '1', '-'], { stdio: ['ignore', 'pipe', 'ignore'] });
  proc = p;
  procStart = Date.now();
  lastNonZero = Date.now();
  p.on('error', () => {
    disabled = true; // sem pw-record (outro sistema): vigia desligado
    proc = null;
  });
  p.on('exit', () => proc === p && (proc = null));
  p.stdout!.on('data', (b: Buffer) => {
    lastData = Date.now();
    for (let i = 0; i + 1 < b.length; i += 2) if (b[i] !== 0 || b[i + 1] !== 0) {
      lastNonZero = lastData;
      break;
    }
  });
}

function stopCapture() {
  if (!proc) return;
  proc.kill('SIGTERM');
  proc = null;
}

/**
 * Chamado a cada status da interface (1×/s). graphDb = pico do analisador depois da engine
 * (o que a página manda para a saída). trigger(n) = pedir reinício (n = tentativa seguida).
 */
let attempts = 0;
export function outWatch(ui: { playing?: boolean; graphDb?: number | null }, trigger: (attempt: number) => void) {
  if (disabled || process.platform !== 'linux') return;
  const now = Date.now();
  const sounding = !!ui.playing && typeof ui.graphDb === 'number' && ui.graphDb > -50;
  if (ui.playing) {
    if (idleTimer) clearTimeout(idleTimer), (idleTimer = null);
    void startCapture();
  } else if (proc && !idleTimer) idleTimer = setTimeout(() => (stopCapture(), (idleTimer = null)), 10000);
  signalSince = sounding ? signalSince || now : 0;
  if (!sounding || !proc) return;
  const fresh = now - lastData < 1000 && now - procStart > 1500;
  // até 3 tentativas (cada vez mais fortes); se nada resolver, para de insistir até o som voltar
  if (fresh && attempts < 3 && now - signalSince > 1500 && now - lastNonZero > 1500 && now - lastTrigger > 4000) {
    lastTrigger = now;
    void appStream().then((s) => {
      if (!s || s.silenced) return;
      // o stream pode ter mudado de placa (fone, HDMI...): passa a ouvir a nova
      if (proc && s.sink !== capturedSink) return stopCapture();
      trigger(++attempts);
    });
  }
  if (now - lastNonZero < 500) attempts = 0;
}

export function outWatchStop() {
  stopCapture();
}
