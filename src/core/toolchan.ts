// Ferramentas como canais do rack: Amp, Melodify e Stitcher são "instrumentos" que se
// adicionam no rack como qualquer outro. O canal é do tipo "audio" com `tool`:
//
// - livre (sem áudio): duplo clique abre a ferramenta para gravar (o amp ao vivo, o
//   Melodify ou o Stitcher vazios);
// - ligado: o que a ferramenta gravou fica neste mesmo canal (a lista de áudios aponta
//   para ele e os clipes da playlist tocam por ele); duplo clique abre a ferramenta já
//   no áudio (o reamp no amp, o áudio no Melodify, a sessão no Stitcher);
// - "Excluir gravação" apaga os áudios e os clipes do canal e ele volta a ser livre,
//   pronto para gravar de novo.
//
// Canais de gravações do amp de versões antigas (com `amp` e sem `tool`) contam como amp.

import type { AudioItem, Channel, Effect, Project, ToolKind } from './model.js';
import { set, rem, type Op } from './ops.js';
import { newAudioChannel } from './audiochan.js';
import type { ActionResult } from './actions.js';

export const TOOL_LABEL: Record<ToolKind, string> = { amp: 'Amp', tune: 'Melodify', stitch: 'Stitcher' };
export const TOOL_ICON: Record<ToolKind, string> = { amp: 'guitar', tune: 'tune', stitch: 'stitch' };
export const TOOL_HINT: Record<ToolKind, string> = {
  amp: 'Amp de guitarra: grava a guitarra com os pedais; depois de gravar, abre no áudio (mudar os pedais refaz a gravação)',
  tune: 'Melodify: grava ou abre um áudio e edita as notas (afinação, tom)',
  stitch: 'Stitcher: grava vários takes da mesma parte e junta os melhores trechos',
};

/** A ferramenta que o canal é (ou undefined, se é um canal comum). */
export function toolOf(ch: Channel | undefined): ToolKind | undefined {
  if (!ch || ch.type !== 'audio') return undefined;
  return ch.tool ?? (ch.amp ? 'amp' : undefined);
}

/** Áudios da lista que são deste canal. */
export const channelAudios = (p: Project, chId: string): AudioItem[] => (p.audios ?? []).filter((a) => a.channel === chId);

/** O canal da ferramenta já tem o que ela gravou (áudio, clipes ou sessão)? */
export function toolLinked(p: Project, ch: Channel): boolean {
  if (channelAudios(p, ch.id).length) return true;
  if (p.clips.some((c) => c.kind === 'audio' && c.channel === ch.id)) return true;
  return !!ch.stitch?.ids.length;
}

/** O áudio principal do canal: o do sample do canal, ou o primeiro que não é variante. */
export function mainAudio(p: Project, ch: Channel): AudioItem | undefined {
  const list = channelAudios(p, ch.id);
  const s = String(ch.params.sample ?? '');
  return list.find((a) => s && (a.path === s || a.original === s || a.edited === s)) ?? list.find((a) => !a.variantOf) ?? list[0];
}

/** Nome livre: "Amp 1", "Amp 2"... */
function freeName(p: Project, base: string) {
  const taken = new Set([...p.channels.map((c) => c.name), ...(p.audios ?? []).map((a) => a.name)]);
  let n = 1;
  while (taken.has(`${base} ${n}`)) n++;
  return `${base} ${n}`;
}

/**
 * Canal novo de uma ferramenta (livre). No amp, `chain`/`outGainDb` são os pedais iniciais
 * (sem eles, a interface usa os do último amp ao abrir).
 */
export function addToolChannel(p: Project, a: { tool: ToolKind; name?: string; chain?: Effect[]; outGainDb?: number }): ActionResult {
  const tool = a.tool;
  if (!TOOL_LABEL[tool]) throw new Error(`Ferramenta desconhecida: ${tool} (use amp, tune ou stitch)`);
  const name = a.name ?? freeName(p, TOOL_LABEL[tool]);
  const extra: Partial<Channel> = { tool };
  if (tool === 'amp' && a.chain) extra.amp = { chain: a.chain, outGainDb: a.outGainDb ?? 0 };
  const nc = newAudioChannel(p, name, '', extra);
  return { ops: nc.ops, result: { id: nc.id, name, tool } };
}

/**
 * Apaga o que a ferramenta gravou (áudios do canal, clipes deles na playlist e a sessão do
 * Stitcher) e deixa o canal livre de novo. Os arquivos continuam no disco; desfazer volta tudo.
 */
export function clearToolChannel(p: Project, a: { channel: string }): ActionResult {
  const ch = p.channels.find((c) => c.id === a.channel) ?? p.channels.find((c) => c.name.toLowerCase() === a.channel.toLowerCase());
  if (!ch) throw new Error(`Canal não encontrado: ${a.channel}`);
  const tool = toolOf(ch);
  if (!tool) throw new Error(`${ch.name} não é um canal de ferramenta (Amp, Melodify ou Stitcher)`);
  const items = channelAudios(p, ch.id);
  const paths = new Set<string>();
  for (const it of items) for (const k of [it.path, it.original, it.edited, it.raw]) if (k) paths.add(k);
  const ops: Op[] = [];
  let clips = 0;
  for (const c of p.clips) {
    if (c.kind !== 'audio') continue;
    if (c.channel === ch.id || (c.sample && paths.has(c.sample))) {
      ops.push(rem(['clips', c.id]));
      clips++;
    }
  }
  for (const it of items) ops.push(rem(['audios', it.id]));
  // automações dos pedais da gravação ficam (são do canal, e o amp continua o mesmo)
  ops.push(set(['channels', ch.id, 'params', 'sample'], ''));
  if (ch.amp) ops.push(set(['channels', ch.id, 'amp', 'sig'], undefined));
  if (ch.stitch) ops.push(set(['channels', ch.id, 'stitch'], null));
  // versões antigas: canal do amp sem `tool` (era a gravação; agora é o amp)
  if (!ch.tool) ops.push(set(['channels', ch.id, 'tool'], tool));
  return { ops, result: { channel: ch.name, tool, audios: items.length, clips } };
}

/** Liga um áudio da lista ao canal da ferramenta (passa a tocar por ele e a abrir nele). */
export function linkToolAudio(p: Project, a: { channel: string; audio: string; main?: boolean }): ActionResult {
  const ch = p.channels.find((c) => c.id === a.channel);
  if (!ch || !toolOf(ch)) throw new Error('Canal de ferramenta não encontrado');
  const it = (p.audios ?? []).find((x) => x.id === a.audio);
  if (!it) throw new Error('Áudio não encontrado na lista');
  const ops: Op[] = [];
  if (it.channel !== ch.id) {
    ops.push(set(['audios', it.id, 'channel'], ch.id));
    // os clipes deste arquivo passam a tocar pelo canal da ferramenta
    for (const c of p.clips) if (c.kind === 'audio' && c.sample && (c.sample === it.path || c.sample === it.original)) ops.push(set(['clips', c.id, 'channel'], ch.id));
    // o canal de áudio próprio que ele ganhou (completeOps) sai se ficou vazio
    const old = it.channel ? p.channels.find((c) => c.id === it.channel && c.type === 'audio' && !toolOf(c)) : undefined;
    if (old && !(p.audios ?? []).some((x) => x.id !== it.id && x.channel === old.id) && !p.clips.some((c) => c.channel === old.id && !(c.sample === it.path || c.sample === it.original))) {
      ops.push(rem(['channels', old.id]));
      if (old.insert > 0 && p.mixer[old.insert]?.name === old.name) ops.push(set(['mixer', old.insert, 'name'], `Insert ${old.insert}`));
    }
  }
  if (a.main !== false && (!ch.params.sample || a.main)) ops.push(set(['channels', ch.id, 'params', 'sample'], it.path));
  return { ops, result: { channel: ch.name, audio: it.name } };
}
