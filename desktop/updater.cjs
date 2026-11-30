// Atualização do app pelos releases do GitHub.
//
// - Na abertura, procura a versão mais nova (API de releases do GitHub, com limite de tempo:
//   sem internet o app abre normal).
// - "Atualizar automaticamente" ligado (padrão) e sistema com instalação automática
//   (Windows pelo instalador NSIS, Linux pelo AppImage): baixa e instala ANTES de terminar de
//   carregar o projeto — a tela de carregamento mostra o progresso e o app reinicia já novo.
// - Desligado, ou sistema sem instalação automática (macOS sem assinatura, .deb): a interface
//   mostra um aviso depois que o projeto abre, com um botão para atualizar (ou baixar).
// A escolha fica em <userData>/update.json (o processo principal precisa dela antes da interface).

const { app, ipcMain, shell } = require('electron');
const path = require('node:path');
const fs = require('node:fs');

const REPO = 'Felpes-Freitas/music-labs';
const PAGE = `https://github.com/${REPO}/releases/latest`;
const prefsFile = () => path.join(app.getPath('userData'), 'update.json');

function readPrefs() {
  try {
    return { auto: true, ...JSON.parse(fs.readFileSync(prefsFile(), 'utf8')) };
  } catch {
    return { auto: true };
  }
}
function writePrefs(p) {
  try {
    fs.mkdirSync(path.dirname(prefsFile()), { recursive: true });
    fs.writeFileSync(prefsFile(), JSON.stringify(p, null, 2));
  } catch {}
}

/** Versão em uso (MUSICLABS_FAKE_VERSION só para testar a atualização). */
const current = () => process.env.MUSICLABS_FAKE_VERSION || app.getVersion();

/** a > b em versão semântica simples (1.2.10 > 1.2.9). */
function newer(a, b) {
  const pa = String(a).split(/[.-]/).map((x) => parseInt(x, 10) || 0);
  const pb = String(b).split(/[.-]/).map((x) => parseInt(x, 10) || 0);
  for (let i = 0; i < Math.max(pa.length, pb.length); i++) {
    if ((pa[i] ?? 0) !== (pb[i] ?? 0)) return (pa[i] ?? 0) > (pb[i] ?? 0);
  }
  return false;
}

/** Instalação automática dá certo aqui? (Windows instalado; Linux rodando do AppImage) */
function canAutoInstall() {
  if (!app.isPackaged && !process.env.MUSICLABS_FAKE_VERSION) return false;
  if (process.platform === 'win32') return true;
  if (process.platform === 'linux') return !!process.env.APPIMAGE;
  return false; // macOS: o app não é assinado, e o macOS só instala atualização de app assinado
}

/** Arquivo do release para baixar à mão neste sistema (macOS, .deb). */
function assetFor(assets) {
  const name = (re) => assets.find((a) => re.test(a.name))?.browser_download_url;
  if (process.platform === 'darwin') return name(process.arch === 'arm64' ? /-mac-arm64\.dmg$/i : /-mac-x64\.dmg$/i);
  if (process.platform === 'win32') return name(/-win-.*\.exe$/i);
  if (process.platform === 'linux') return process.env.APPIMAGE ? name(/\.AppImage$/i) : name(/\.deb$/i);
  return null;
}

/** Último release no GitHub (null sem internet, sem release ou se já está em dia). */
async function latest() {
  const ctl = new AbortController();
  const timer = setTimeout(() => ctl.abort(), 6000);
  try {
    const r = await fetch(`https://api.github.com/repos/${REPO}/releases/latest`, {
      signal: ctl.signal,
      headers: { Accept: 'application/vnd.github+json', 'User-Agent': 'MusicLabs-updater' },
    });
    if (!r.ok) return null;
    const d = await r.json();
    const version = String(d.tag_name || '').replace(/^v/, '');
    if (!version || !newer(version, current())) return null;
    return { version, notes: String(d.body || '').slice(0, 2000), url: d.html_url || PAGE, asset: assetFor(d.assets || []) };
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
  }
}

let updater = null;
function autoUpdater() {
  if (updater) return updater;
  updater = require('electron-updater').autoUpdater;
  updater.autoDownload = false;
  updater.autoInstallOnAppQuit = false;
  updater.logger = null;
  if (process.env.MUSICLABS_FAKE_VERSION) {
    updater.forceDevUpdateConfig = true;
    updater.currentVersion = process.env.MUSICLABS_FAKE_VERSION;
  }
  return updater;
}

/**
 * @param {{ getWindow: () => Electron.BrowserWindow | null, beforeRestart: () => Promise<void> }} o
 */
function setupUpdater(o) {
  const send = (ch, data) => o.getWindow()?.webContents.send(ch, data);
  // a procura começa junto com o app (antes da janela carregar)
  let check = app.isPackaged || process.env.MUSICLABS_FAKE_VERSION ? latest() : Promise.resolve(null);
  let installing = null;

  /** Baixa e instala pelo electron-updater; o app reinicia na versão nova. */
  function install() {
    if (installing) return installing;
    const u = autoUpdater();
    u.removeAllListeners('download-progress');
    u.on('download-progress', (p) => send('update:progress', { percent: Math.round(p.percent || 0) }));
    installing = (async () => {
      const r = await u.checkForUpdates();
      if (!r || !r.isUpdateAvailable) throw new Error('o release ainda não tem a atualização automática deste sistema');
      await u.downloadUpdate();
      send('update:progress', { percent: 100, done: true });
      await o.beforeRestart().catch(() => {});
      // isSilent: no Windows o instalador roda sem perguntar nada; reabre o app em seguida
      setImmediate(() => u.quitAndInstall(true, true));
    })().catch((e) => {
      installing = null;
      send('update:error', { message: String((e && e.message) || e) });
      throw e;
    });
    return installing;
  }

  ipcMain.handle('update:prefs', () => ({ ...readPrefs(), version: current(), canAuto: canAutoInstall(), packaged: app.isPackaged }));
  ipcMain.handle('update:setAuto', (_e, on) => {
    writePrefs({ ...readPrefs(), auto: !!on });
    return true;
  });
  /**
   * Chamado pela tela de carregamento. installing = já está atualizando (a tela espera o
   * reinício); available = há versão nova para avisar depois que o projeto abrir.
   */
  ipcMain.handle('update:startup', async () => {
    const info = await check;
    if (!info) return { state: 'none' };
    if (readPrefs().auto && canAutoInstall()) {
      install().catch(() => {});
      return { state: 'installing', ...info };
    }
    return { state: 'available', canAuto: canAutoInstall(), ...info };
  });
  /** Procurar de novo (botão nas Configurações). */
  ipcMain.handle('update:check', async () => {
    check = latest();
    const info = await check;
    return info ? { state: 'available', canAuto: canAutoInstall(), ...info } : { state: 'none', version: current() };
  });
  /** Botão "Atualizar" do aviso: instala sozinho onde dá; senão abre o download no navegador. */
  ipcMain.handle('update:install', async () => {
    if (canAutoInstall()) {
      try {
        await install();
        return { ok: true };
      } catch (e) {
        // sem os arquivos de atualização no release: baixa à mão
      }
    }
    const info = await check;
    shell.openExternal((info && info.asset) || (info && info.url) || PAGE);
    return { ok: true, manual: true };
  });
}

module.exports = { setupUpdater, newer };
