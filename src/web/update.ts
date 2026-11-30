// Atualização do app desktop pelos releases do GitHub (o trabalho é do processo principal:
// desktop/updater.cjs). Aqui: na abertura, perguntar se há versão nova; com "atualizar
// automaticamente" a tela de carregamento mostra o download e o app reinicia já novo; sem,
// um aviso depois que o projeto abre, com o botão para atualizar.

import { state, emit, onState, toast } from './state';
import { askConfirm } from './ui/Dialog';
import type { UpdateInfo } from './ui/Toolbar';

const api = () => window.mlabsWindow?.update;

/** Avisa da versão nova (depois que o projeto terminou de abrir). */
export async function offerUpdate(info: UpdateInfo) {
  if (!info.version) return;
  const auto = !!info.canAuto;
  const ok = await askConfirm({
    title: `Nova versão do Music Labs: ${info.version}`,
    message: auto
      ? 'Quer atualizar agora? O projeto é salvo e o app reinicia já na versão nova.'
      : 'Neste sistema a atualização é feita pelo instalador: o download da versão nova abre no navegador.',
    ok: auto ? 'Atualizar' : 'Baixar',
    cancel: 'Depois',
  });
  if (!ok) return;
  if (auto) {
    state.updating = { version: info.version, percent: 0 };
    emit();
  }
  const r = await api()!.install();
  if (r.manual) {
    state.updating = null;
    emit();
    toast('Download da versão nova aberto no navegador');
  }
}

/** Mostra o aviso assim que o projeto terminar de carregar. */
function afterLoad(info: UpdateInfo) {
  const go = () => {
    if (state.loading) return false;
    void offerUpdate(info);
    return true;
  };
  if (go()) return;
  const off = onState(() => go() && off());
}

export async function startUpdates() {
  const u = api();
  if (!u) return;
  u.onProgress((p) => {
    if (!state.updating) return;
    state.updating = { ...state.updating, percent: p.percent, done: !!p.done };
    emit();
  });
  u.onError((e) => {
    const was = state.updating;
    state.updating = null;
    emit();
    toast(`Não deu para atualizar sozinho: ${e.message}`);
    if (was) afterLoad({ state: 'available', version: was.version, canAuto: false });
  });
  try {
    const info = await u.startup();
    if (info.state === 'installing') {
      state.updating = { version: info.version!, percent: 0 };
      emit();
    } else if (info.state === 'available') afterLoad(info);
  } catch {}
}
