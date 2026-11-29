// Pacotes de Downloads: baixa áudio de um servidor local, recusa página HTML, abre .zip,
// guarda créditos, renomeia e remove — tudo dentro de uma pasta temporária.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const home = mkdtempSync(join(tmpdir(), 'mlabs-dl-test-'));
process.env.MUSICLABS_HOME = home;
process.env.MUSICLABS_STATE_DIR = join(home, 'state');
const dl = await import('../src/server/downloads.ts');

/** WAV PCM 16 bits mono de 0,5 s (um seno). */
function wav(): Buffer {
  const sr = 22050, n = sr / 2;
  const b = Buffer.alloc(44 + n * 2);
  b.write('RIFF', 0); b.writeUInt32LE(36 + n * 2, 4); b.write('WAVE', 8); b.write('fmt ', 12);
  b.writeUInt32LE(16, 16); b.writeUInt16LE(1, 20); b.writeUInt16LE(1, 22); b.writeUInt32LE(sr, 24);
  b.writeUInt32LE(sr * 2, 28); b.writeUInt16LE(2, 32); b.writeUInt16LE(16, 34); b.write('data', 36); b.writeUInt32LE(n * 2, 40);
  for (let i = 0; i < n; i++) b.writeInt16LE(Math.round(Math.sin((i / sr) * 2 * Math.PI * 440) * 12000), 44 + i * 2);
  return b;
}

const tmp = mkdtempSync(join(tmpdir(), 'mlabs-zip-'));
writeFileSync(join(tmp, 'clap a.wav'), wav());
writeFileSync(join(tmp, 'clap b.wav'), wav());
writeFileSync(join(tmp, 'leia.txt'), 'oi');
execFileSync('python3', ['-c', `import zipfile,sys;z=zipfile.ZipFile(sys.argv[1],'w');[z.write(sys.argv[2]+'/'+f,'sub/'+f) for f in ['clap a.wav','clap b.wav','leia.txt']]`, join(tmp, 'p.zip'), tmp]);
const zip = readFileSync(join(tmp, 'p.zip'));

const server = createServer((req, res) => {
  if (req.url === '/som/aplauso.wav') return res.writeHead(200, { 'content-type': 'audio/wav' }).end(wav());
  if (req.url === '/semtipo') return res.writeHead(200, { 'content-type': 'application/octet-stream' }).end(wav());
  if (req.url === '/pagina') return res.writeHead(200, { 'content-type': 'text/html' }).end('<!doctype html><p>baixe aqui</p>');
  if (req.url === '/lixo.mp3') return res.writeHead(200, { 'content-type': 'audio/mpeg' }).end(Buffer.alloc(3000, 7));
  if (req.url === '/pack.zip') return res.writeHead(200, { 'content-type': 'application/zip' }).end(zip);
  res.writeHead(404).end();
});
await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
const base = `http://127.0.0.1:${(server.address() as any).port}`;

test('baixa para um pacote, recusa o que não é áudio e guarda créditos', async () => {
  const r = await dl.downloadToPack('Aplausos', [
    { url: `${base}/som/aplauso.wav`, page: 'https://exemplo/pagina', license: 'CC0', author: 'Fulano' },
    { url: `${base}/semtipo`, name: 'Aplauso curto' },
    { url: `${base}/pagina` },
    { url: `${base}/lixo.mp3` },
    { url: `${base}/nada.wav` },
    { url: 'file:///etc/passwd' },
  ]);
  assert.equal(r.pack, 'Aplausos');
  const ok = r.results.filter((x) => x.ok);
  assert.equal(ok.length, 2);
  const errs = r.results.filter((x) => !x.ok).map((x) => (x as any).error);
  assert.match(errs[0], /página/);
  assert.match(errs[1], /áudio/);
  assert.match(errs[2], /404/);
  assert.match(errs[3], /http/);
  // sem tipo conhecido: decodifica e vira WAV
  const curto = (ok[1] as any).files[0];
  assert.equal(curto.name, 'Aplauso curto');
  assert.ok(curto.path.endsWith('.wav') && existsSync(curto.path));
  assert.ok(Math.abs(curto.durationSec - 0.5) < 0.05);
  const packs = dl.listPacks();
  assert.equal(packs.length, 1);
  assert.deepEqual(packs[0].files.map((f) => f.name), ['aplauso', 'Aplauso curto']);
  assert.equal(packs[0].files[0].license, 'CC0');
});

test('mesmo pacote com outra caixa reaproveita; zip vira vários sons; nomes repetidos ganham número', async () => {
  const r = await dl.downloadToPack('aplausos', [{ url: `${base}/pack.zip` }, { url: `${base}/som/aplauso.wav` }]);
  assert.equal(r.pack, 'Aplausos');
  const names = dl.listPacks()[0].files.map((f) => f.name);
  assert.deepEqual(names, ['aplauso', 'aplauso 2', 'Aplauso curto', 'clap a', 'clap b']);
});

test('nome de pacote não escapa da pasta Downloads', async () => {
  const r = await dl.downloadToPack('../../fora', [{ url: `${base}/som/aplauso.wav` }]);
  assert.ok(r.path.startsWith(dl.DOWNLOADS_DIR));
});

test('renomear e remover', () => {
  dl.renameDownload('Aplausos', 'Palmas', 'clap a');
  dl.renameDownload('Aplausos', 'Plateia');
  const p = dl.listPacks().find((x) => x.pack === 'Plateia')!;
  assert.ok(p.files.some((f) => f.name === 'Palmas'));
  dl.removeDownload('Plateia', 'Palmas');
  assert.ok(!dl.listPacks().find((x) => x.pack === 'Plateia')!.files.some((f) => f.name === 'Palmas'));
  dl.removeDownload('Plateia');
  assert.ok(!dl.listPacks().some((x) => x.pack === 'Plateia'));
  server.close();
});
