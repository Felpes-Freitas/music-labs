// Pacotes de downloads: sons baixados da internet (pelo Claude, via MCP) ficam em
// ~/MusicLabs/Downloads/<pacote>/. A pasta Downloads é uma fonte fixa da biblioteca
// (aparece como o programa "Downloads" no menu de instrumentos e no navegador), e cada
// pacote é uma subpasta. fontes.json em cada pacote guarda de onde veio cada arquivo
// (URL, página, autor e licença), para dar os créditos.

import { spawn } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, extname, join, resolve, sep } from 'node:path';
import { HOME_DIR } from './store.js';
import { AUDIO_EXTS } from './library.js';
import { ffmpegPath } from './samples.js';

export const DOWNLOADS_DIR = join(HOME_DIR, 'Downloads');
mkdirSync(DOWNLOADS_DIR, { recursive: true });

const MAX_BYTES = 150 * 1024 * 1024;
const CREDITS = 'fontes.json';

export interface Credit {
  file: string;
  url: string;
  page?: string;
  author?: string;
  license?: string;
  at: string;
}

export interface DownloadRequest {
  url: string;
  /** Nome do arquivo (sem extensão); sem nome, o da URL. */
  name?: string;
  /** Página do som (para os créditos). */
  page?: string;
  author?: string;
  license?: string;
}

export type DownloadResult = { url: string; ok: true; files: { name: string; path: string; durationSec: number }[] } | { url: string; ok: false; error: string };

/** Nome seguro para arquivo/pasta (sem barras, sem caracteres proibidos no Windows). */
export function safeName(s: string): string {
  const n = s
    .replace(/[\u0000-\u001f<>:"/\\|?*]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .replace(/^\.+/, '')
    .replace(/[. ]+$/, '')
    .slice(0, 80);
  return n || 'sem nome';
}

/** Pasta do pacote, sempre dentro de Downloads. */
function packDir(pack: string): string {
  const d = resolve(DOWNLOADS_DIR, safeName(pack));
  if (!d.startsWith(resolve(DOWNLOADS_DIR) + sep)) throw new Error('nome de pacote inválido');
  return d;
}

/** Acha o pacote pelo nome sem diferenciar maiúsculas (para não criar "Aplausos" e "aplausos"). */
function findPack(pack: string): string | null {
  const want = safeName(pack).toLowerCase();
  try {
    for (const d of readdirSync(DOWNLOADS_DIR)) if (d.toLowerCase() === want && statSync(join(DOWNLOADS_DIR, d)).isDirectory()) return join(DOWNLOADS_DIR, d);
  } catch {}
  return null;
}

function readCredits(dir: string): Credit[] {
  try {
    const c = JSON.parse(readFileSync(join(dir, CREDITS), 'utf8'));
    return Array.isArray(c) ? c : [];
  } catch {
    return [];
  }
}
function writeCredits(dir: string, list: Credit[]) {
  writeFileSync(join(dir, CREDITS), JSON.stringify(list, null, 2));
}

const isAudio = (f: string) => AUDIO_EXTS.has(extname(f).toLowerCase());

/** Pacotes e seus sons (com créditos). */
export function listPacks() {
  const out: { pack: string; path: string; files: { name: string; path: string; kb: number; url?: string; page?: string; author?: string; license?: string }[] }[] = [];
  let dirs: string[] = [];
  try {
    dirs = readdirSync(DOWNLOADS_DIR).filter((d) => statSync(join(DOWNLOADS_DIR, d)).isDirectory());
  } catch {}
  for (const d of dirs.sort((a, b) => a.localeCompare(b, 'pt', { numeric: true }))) {
    const dir = join(DOWNLOADS_DIR, d);
    const credits = readCredits(dir);
    const files = readdirSync(dir)
      .filter(isAudio)
      .map((f) => {
        const c = credits.find((x) => x.file === f);
        return { name: f.replace(/\.[a-z0-9]{2,5}$/i, ''), path: join(dir, f), kb: Math.round(statSync(join(dir, f)).size / 1024), url: c?.url, page: c?.page, author: c?.author, license: c?.license };
      })
      .sort((a, b) => a.name.localeCompare(b.name, 'pt', { numeric: true }));
    out.push({ pack: d, path: dir, files });
  }
  return out;
}

const TYPE_EXT: Record<string, string> = {
  'audio/mpeg': '.mp3',
  'audio/mp3': '.mp3',
  'audio/wav': '.wav',
  'audio/x-wav': '.wav',
  'audio/wave': '.wav',
  'audio/vnd.wave': '.wav',
  'audio/ogg': '.ogg',
  'application/ogg': '.ogg',
  'audio/flac': '.flac',
  'audio/x-flac': '.flac',
  'audio/aiff': '.aiff',
  'audio/x-aiff': '.aiff',
  'audio/mp4': '.m4a',
  'audio/x-m4a': '.m4a',
  'audio/aac': '.m4a',
  'audio/opus': '.opus',
  'audio/webm': '.webm',
};

/** Roda o ffmpeg; devolve a saída de erro em caso de falha. */
function ffmpeg(args: string[]): Promise<string> {
  return new Promise((res, rej) => {
    const ff = spawn(ffmpegPath(), ['-v', 'error', '-y', ...args], { stdio: ['ignore', 'ignore', 'pipe'] });
    let err = '';
    ff.stderr!.on('data', (c) => (err += c));
    ff.on('error', rej);
    ff.on('close', (code) => (code === 0 ? res(err) : rej(new Error(err.trim().slice(0, 300) || `ffmpeg saiu com ${code}`))));
  });
}

/** Duração em segundos (decodificando de verdade: confirma que é áudio que o app toca). */
async function probe(path: string): Promise<number> {
  const err = await new Promise<string>((res, rej) => {
    const ff = spawn(ffmpegPath(), ['-v', 'info', '-i', path, '-vn', '-f', 'null', '-'], { stdio: ['ignore', 'ignore', 'pipe'] });
    let e = '';
    ff.stderr!.on('data', (c) => (e += c));
    ff.on('error', rej);
    ff.on('close', (code) => (code === 0 ? res(e) : rej(new Error('o arquivo baixado não é um áudio válido'))));
  });
  const all = [...err.matchAll(/time=(\d+):(\d+):([\d.]+)/g)];
  const m = all[all.length - 1] ?? /Duration: (\d+):(\d+):([\d.]+)/.exec(err);
  if (!m) throw new Error('o arquivo baixado não é um áudio válido');
  const sec = Number(m[1]) * 3600 + Number(m[2]) * 60 + Number(m[3]);
  if (!(sec > 0)) throw new Error('áudio vazio');
  return Math.round(sec * 100) / 100;
}

/** Caminho livre: "nome.wav", senão "nome 2.wav"... */
function freePath(dir: string, name: string, ext: string): string {
  let p = join(dir, `${name}${ext}`);
  for (let i = 2; existsSync(p); i++) p = join(dir, `${name} ${i}${ext}`);
  return p;
}

async function fetchBytes(url: string): Promise<{ bytes: Buffer; type: string; finalUrl: string }> {
  let u: URL;
  try {
    u = new URL(url);
  } catch {
    throw new Error('URL inválida');
  }
  if (u.protocol !== 'https:' && u.protocol !== 'http:') throw new Error('só http(s)');
  // identificação genérica (sem dados do usuário)
  const res = await fetch(u, { redirect: 'follow', signal: AbortSignal.timeout(90_000), headers: { 'user-agent': 'MusicLabs-sample-downloader/1.0', accept: 'audio/*, application/zip, application/octet-stream;q=0.9, */*;q=0.5' } });
  if (!res.ok) throw new Error(`o site respondeu ${res.status} ${res.statusText}`);
  const len = Number(res.headers.get('content-length') ?? 0);
  if (len > MAX_BYTES) throw new Error(`arquivo grande demais (${Math.round(len / 1048576)} MB; limite ${MAX_BYTES / 1048576} MB)`);
  const reader = res.body?.getReader();
  if (!reader) throw new Error('resposta vazia');
  const chunks: Uint8Array[] = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.byteLength;
    if (total > MAX_BYTES) {
      await reader.cancel();
      throw new Error(`arquivo grande demais (limite ${MAX_BYTES / 1048576} MB)`);
    }
    chunks.push(value);
  }
  return { bytes: Buffer.concat(chunks), type: (res.headers.get('content-type') ?? '').split(';')[0].trim().toLowerCase(), finalUrl: res.url || url };
}

/**
 * Baixa sons para um pacote (criado se não existir). Cada URL precisa ser o arquivo de
 * áudio em si (mp3, wav, ogg, flac, aiff, m4a, opus, webm) ou um .zip com áudios dentro.
 * Formatos que a biblioteca não lê (webm) viram WAV. Arquivo que não decodifica é recusado.
 */
export async function downloadToPack(pack: string, reqs: DownloadRequest[]): Promise<{ pack: string; path: string; results: DownloadResult[] }> {
  const dir = findPack(pack) ?? packDir(pack);
  mkdirSync(dir, { recursive: true });
  const credits = readCredits(dir);
  const results: DownloadResult[] = [];
  for (const r of reqs) {
    const tmp = mkdtempSync(join(tmpdir(), 'mlabs-dl-'));
    try {
      const { bytes, type, finalUrl } = await fetchBytes(r.url);
      if (type === 'text/html' || /^\s*<(!doctype|html)/i.test(bytes.subarray(0, 64).toString('latin1')))
        throw new Error('a URL é uma página, não o arquivo de áudio (use o link direto do arquivo)');
      const urlName = decodeURIComponent(basename(new URL(finalUrl).pathname)) || 'som';
      const urlExt = extname(urlName).toLowerCase();
      const isZip = bytes[0] === 0x50 && bytes[1] === 0x4b && bytes[2] === 0x03 && bytes[3] === 0x04;
      const base = safeName(r.name ?? urlName.replace(/\.[a-z0-9]{2,5}$/i, ''));
      // arquivos de entrada (um, ou os áudios de dentro do zip)
      const inputs: { src: string; name: string }[] = [];
      if (isZip) {
        const zip = join(tmp, 'pacote.zip');
        writeFileSync(zip, bytes);
        const out = join(tmp, 'x');
        mkdirSync(out);
        // -j: sem as pastas de dentro do zip (nada escapa da pasta temporária)
        await new Promise<void>((res, rej) => {
          const u = spawn('unzip', ['-qq', '-j', '-o', zip, '-d', out], { stdio: 'ignore' });
          u.on('error', () => rej(new Error('para abrir .zip é preciso o programa "unzip" instalado')));
          u.on('close', (c) => (c === 0 || c === 1 ? res() : rej(new Error('não consegui abrir o .zip'))));
        });
        const found = readdirSync(out).filter((f) => isAudio(f) || /\.webm$/i.test(f));
        if (!found.length) throw new Error('o .zip não tem arquivos de áudio');
        for (const f of found) inputs.push({ src: join(out, f), name: found.length === 1 ? base : safeName(f.replace(/\.[a-z0-9]{2,5}$/i, '')) });
      } else {
        const ext = TYPE_EXT[type] ?? (urlExt && (AUDIO_EXTS.has(urlExt) || urlExt === '.webm') ? urlExt : '.bin');
        const src = join(tmp, `arquivo${ext}`);
        writeFileSync(src, bytes);
        inputs.push({ src, name: base });
      }
      const files: { name: string; path: string; durationSec: number }[] = [];
      for (const inp of inputs) {
        const durationSec = await probe(inp.src); // recusa o que não é áudio
        let ext = extname(inp.src).toLowerCase();
        let src = inp.src;
        if (!AUDIO_EXTS.has(ext)) {
          // formato que a biblioteca não lista (webm, desconhecido): vira WAV
          const wav = join(tmp, `${basename(inp.src)}.wav`);
          await ffmpeg(['-i', inp.src, '-vn', '-c:a', 'pcm_s24le', wav]);
          src = wav;
          ext = '.wav';
        }
        const dest = freePath(dir, inp.name, ext);
        renameSync(src, dest);
        files.push({ name: basename(dest).replace(/\.[a-z0-9]{2,5}$/i, ''), path: dest, durationSec });
        credits.push({ file: basename(dest), url: r.url, page: r.page, author: r.author, license: r.license, at: new Date().toISOString() });
      }
      results.push({ url: r.url, ok: true, files });
    } catch (e) {
      results.push({ url: r.url, ok: false, error: (e as Error).message });
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  }
  writeCredits(dir, credits);
  return { pack: basename(dir), path: dir, results };
}

/** Apaga um som do pacote, ou o pacote inteiro (sem `file`). */
export function removeDownload(pack: string, file?: string): { removed: string[] } {
  const dir = findPack(pack);
  if (!dir) throw new Error(`pacote "${pack}" não existe`);
  if (!file) {
    const n = readdirSync(dir).filter(isAudio).length;
    rmSync(dir, { recursive: true, force: true });
    return { removed: [`${basename(dir)} (${n} sons)`] };
  }
  const want = file.toLowerCase();
  const hits = readdirSync(dir).filter((f) => isAudio(f) && (f.toLowerCase() === want || f.replace(/\.[a-z0-9]{2,5}$/i, '').toLowerCase() === want));
  if (!hits.length) throw new Error(`"${file}" não está em ${basename(dir)}`);
  for (const f of hits) rmSync(join(dir, f));
  writeCredits(dir, readCredits(dir).filter((c) => !hits.includes(c.file)));
  return { removed: hits };
}

/** Renomeia um pacote ou um som dele. */
export function renameDownload(pack: string, to: string, file?: string): { path: string } {
  const dir = findPack(pack);
  if (!dir) throw new Error(`pacote "${pack}" não existe`);
  if (!file) {
    const dest = packDir(to);
    if (existsSync(dest) && resolve(dest).toLowerCase() !== resolve(dir).toLowerCase()) throw new Error(`já existe um pacote "${basename(dest)}"`);
    renameSync(dir, dest);
    return { path: dest };
  }
  const want = file.toLowerCase();
  const f = readdirSync(dir).find((x) => isAudio(x) && (x.toLowerCase() === want || x.replace(/\.[a-z0-9]{2,5}$/i, '').toLowerCase() === want));
  if (!f) throw new Error(`"${file}" não está em ${basename(dir)}`);
  const dest = freePath(dir, safeName(to), extname(f));
  renameSync(join(dir, f), dest);
  writeCredits(dir, readCredits(dir).map((c) => (c.file === f ? { ...c, file: basename(dest) } : c)));
  return { path: dest };
}
