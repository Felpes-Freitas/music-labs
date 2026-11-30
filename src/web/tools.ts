// Ferramentas como canais do rack (core/toolchan.ts): abrir a ferramenta de um canal no
// estado certo (livre = gravar; ligado = o áudio que ela gravou), criar o canal quando a
// ferramenta é aberta pelo menu/atalho e excluir a gravação para gravar de novo.

import type { ToolKind } from '../core/model';
import * as T from '../core/toolchan';
import { state, act, emit, closeWindow, selectChannel, toast, setToolHook, type WindowId } from './state';
import { openAmpReamp } from './reamp';
import { openTuneChannel } from './ui/Tune';
import { openStitchChannel } from './ui/Stitch';
import { askConfirm } from './ui/Dialog';

const WIN: Record<ToolKind, WindowId> = { amp: 'amp', tune: 'tune', stitch: 'stitch' };
/** Último canal aberto de cada ferramenta (F10/F11/F12 voltam para ele). */
const last: Partial<Record<ToolKind, string>> = {};

/** Abre a ferramenta do canal: livre, para gravar; ligada, no áudio que ela gravou. */
export function openToolChannel(chId: string) {
  const ch = state.project.channels.find((c) => c.id === chId);
  const tool = T.toolOf(ch);
  if (!ch || !tool) return false;
  last[tool] = ch.id;
  selectChannel(ch.id);
  if (tool === 'amp') openAmpReamp(ch.id);
  else if (tool === 'tune') openTuneChannel(ch.id);
  else openStitchChannel(ch.id);
  emit();
  return true;
}

/** Canal novo da ferramenta (livre), já aberto. */
export function newToolChannel(tool: ToolKind, open = true): string | null {
  const r = act(T.addToolChannel, { tool });
  if (!r) return null;
  const id = (r as { id: string }).id;
  selectChannel(id);
  if (open) openToolChannel(id);
  toast(`${(r as { name: string }).name} no rack: ${tool === 'stitch' ? 'grave ou adicione os takes' : 'grave ou abra um áudio'}${tool === 'amp' ? '' : ''}`);
  return id;
}

/**
 * O canal da ferramenta para usar agora: o selecionado (se for dela), o último aberto, um
 * livre que já exista ou um novo. Assim o menu/atalho não enche o rack de canais.
 */
export function toolChannelFor(tool: ToolKind): string | null {
  const p = state.project;
  const ok = (id?: string | null) => !!id && T.toolOf(p.channels.find((c) => c.id === id)) === tool;
  if (ok(state.channelId)) return state.channelId;
  if (ok(last[tool])) return last[tool]!;
  const free = p.channels.find((c) => T.toolOf(c) === tool && !T.toolLinked(p, c));
  if (free) return free.id;
  return newToolChannel(tool, false);
}

/** Atalho/menu/botão da ferramenta: abre (no canal certo) ou fecha se já estiver aberta. */
export function toggleTool(tool: ToolKind, toggle = true) {
  if (toggle && state.windows[WIN[tool]].open) return closeWindow(WIN[tool]);
  const id = toolChannelFor(tool);
  if (id) openToolChannel(id);
}

/** Apaga o que a ferramenta gravou e deixa o canal livre (pergunta antes). */
export async function clearToolRecording(chId: string) {
  const p = state.project;
  const ch = p.channels.find((c) => c.id === chId);
  const tool = T.toolOf(ch);
  if (!ch || !tool) return;
  const n = T.channelAudios(p, chId).length;
  const clips = p.clips.filter((c) => c.kind === 'audio' && c.channel === chId).length;
  const what = tool === 'stitch' ? 'os takes, a costura e os clipes dela na playlist' : `${n > 1 ? `os ${n} áudios` : 'o áudio'} e ${clips ? (clips > 1 ? `os ${clips} clipes` : 'o clipe') + ' na playlist' : 'o que estiver na playlist'}`;
  const ok = await askConfirm({
    title: `Excluir a gravação de ${ch.name}?`,
    message: `Sai(em) ${what}. ${ch.name} continua no rack, livre para gravar de novo (desfazer volta tudo; os arquivos ficam no disco).`,
    ok: 'Excluir gravação',
    danger: true,
  });
  if (!ok) return;
  if (act(T.clearToolChannel, { channel: chId })) toast(`${ch.name} livre de novo: pode gravar`);
  openToolChannel(chId);
}

// pedido do MCP (ui open "amp"/"tune"/"stitch"): abre no canal certo
setToolHook((w) => {
  const tool = (['amp', 'tune', 'stitch'] as ToolKind[]).find((t) => WIN[t] === w);
  if (!tool) return false;
  toggleTool(tool, false);
  return true;
});
