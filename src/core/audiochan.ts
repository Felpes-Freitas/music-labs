// Áudios como canais do rack (como no FL Studio): cada áudio do projeto tem um canal do
// tipo "audio" com volume, pan, insert do mixer e efeitos; os clipes de áudio da playlist
// tocam por esse canal. Áudios não ganham pattern: o rack os mostra pelo filtro de tipo
// (Tudo / Instrumentos / Áudios / Automações). Os patterns-grupo de versões antigas (um
// pattern vazio por áudio, que enchia a lista de lixo) são apagados aqui.
//
// completeOps olha o projeto depois de uma edição e devolve o que falta para ele ficar
// coerente: canais dos áudios novos, o insert do mixer e as tracks que
// os clipes usam (a playlist mostra tracks infinitas; só as usadas existem no projeto).
// Roda em toda edição (interface e servidor) e ao abrir projetos antigos.

import type { Channel, Clip, Pattern, Project } from './model.js';
import { color, uid } from './model.js';
import { ins, rem, set, type Op } from './ops.js';
import { ampSig } from './reamp.js';

/** Nome do arquivo sem pasta e sem extensão. */
export const fileLabel = (path: string) => (path.split(/[\\/]/).pop() ?? path).replace(/\.[a-z0-9]{2,5}$/i, '');

/** Insert livre do mixer (sem canal, nome padrão, sem efeitos), ou 0 (master). */
function freeInsert(p: Project, taken: Set<number>): number {
  for (let i = 1; i < p.mixer.length; i++) {
    if (taken.has(i)) continue;
    if (/^Insert \d+$/.test(p.mixer[i].name) && p.mixer[i].effects.length === 0) return i;
  }
  return 0;
}

/** Canal de áudio de um clipe (o do campo channel, se ainda existir). */
export function clipChannel(p: Project, c: Clip): Channel | undefined {
  return c.channel ? p.channels.find((x) => x.id === c.channel && x.type === 'audio') : undefined;
}

/** O canal de áudio de um arquivo (pela lista de áudios ou pelo sample do canal). */
export function audioChannelOf(p: Project, path: string): Channel | undefined {
  const it = (p.audios ?? []).find((a) => a.path === path || a.original === path || a.edited === path);
  const byItem = it?.channel ? p.channels.find((c) => c.id === it.channel && c.type === 'audio') : undefined;
  return byItem ?? p.channels.find((c) => c.type === 'audio' && c.params.sample === path);
}

/** Patterns em que o canal aparece: tem notas nele ou foi posto nele (grupo). */
export function channelInPattern(pat: Pattern, chId: string): boolean {
  return (pat.notes[chId]?.length ?? 0) > 0 || (pat.channels ?? []).includes(chId);
}

export function completeOps(p: Project): Op[] {
  const ops: Op[] = [];
  // lixo de versões antigas: canal criado para a prévia de um take ("live:") que ficou sem
  // clipe nenhum — sai, com o pattern-grupo vazio dele e o nome do insert
  for (const ch of p.channels) {
    if (ch.type !== 'audio' || !String(ch.params.sample ?? '').startsWith('live:')) continue;
    if (p.clips.some((c) => c.channel === ch.id) || (p.audios ?? []).some((a) => a.channel === ch.id)) continue;
    ops.push(rem(['channels', ch.id]));
    for (const pt of p.patterns) if (pt.channels?.length === 1 && pt.channels[0] === ch.id && !Object.values(pt.notes).some((n) => n.length)) ops.push(rem(['patterns', pt.id]));
    if (ch.insert > 0 && p.mixer[ch.insert]?.name === ch.name && !p.channels.some((o) => o.id !== ch.id && o.insert === ch.insert)) ops.push(set(['mixer', ch.insert, 'name'], `Insert ${ch.insert}`));
  }
  // patterns-grupo de áudio de versões antigas: sem notas, sem clipe na playlist, sem tamanho
  // e só com canais de áudio (ou já apagados) no grupo. Patterns do usuário não têm o campo
  // channels, ou têm canais de instrumento com notas.
  const isGroup = (pt: Pattern) =>
    Array.isArray(pt.channels) &&
    !pt.length &&
    !Object.values(pt.notes).some((n) => n.length) &&
    pt.channels.every((id) => !p.channels.some((c) => c.id === id && c.type !== 'audio')) &&
    !p.clips.some((c) => c.patternId === pt.id);
  const groups = p.patterns.filter(isGroup);
  // nunca deixa o projeto sem pattern nenhum
  for (const pt of groups.length === p.patterns.length ? groups.slice(1) : groups) ops.push(rem(['patterns', pt.id]));
  // gravações antigas do amp guardavam os pedais sem id: a engine (reamp em tempo real) e a
  // automação acham cada pedal pelo id, e sem ele todos viravam um só (som estourando)
  for (const ch of p.channels) {
    const chain = ch.amp?.chain;
    if (!chain) continue;
    const ids = new Set<string>();
    if (chain.every((e) => e.id && !ids.has(e.id) && ids.add(e.id))) continue;
    const seen = new Set<string>();
    const fixed = chain.map((e) => {
      const id = e.id && !seen.has(e.id) ? e.id : uid('a');
      seen.add(id);
      return { ...e, id };
    });
    ops.push(set(['channels', ch.id, 'amp', 'chain'], fixed));
  }
  // gravações em que o bruto sobrescreveu a versão com efeitos (mesmo nome de arquivo): marca
  // a cadeia como mudada para o reamp refazer a versão processada a partir do bruto
  for (const ch of p.channels) {
    if (!ch.amp || ch.amp.sig !== ampSig(ch.amp)) continue;
    if ((p.audios ?? []).some((a) => a.channel === ch.id && a.raw && a.raw === a.path)) ops.push(set(['channels', ch.id, 'amp', 'sig'], 'refazer'));
  }
  // sessão do Stitcher de versões antigas (no projeto): vira um canal Stitcher no rack
  if (p.stitch !== undefined && !ops.length) {
    if (p.stitch?.ids?.length) {
      const nc = newAudioChannel(p, 'Stitcher 1', '', { tool: 'stitch', stitch: p.stitch });
      ops.push(...nc.ops);
      // os takes recortados no Melodify (pedaços) passam a ser do canal do Stitcher
      for (const sg of p.stitch.segments) if (sg.piece) {
        const it = (p.audios ?? []).find((a) => a.id === sg.piece!.id);
        if (it) ops.push(set(['audios', it.id, 'channel'], nc.id));
      }
    }
    ops.push(set(['stitch'], undefined));
  }
  if (ops.length) return ops; // o resto na próxima passada, com o projeto já limpo
  // tracks que os clipes usam
  let maxTrack = -1;
  for (const c of p.clips) if (c.track > maxTrack) maxTrack = c.track;
  for (let t = p.tracks.length; t <= maxTrack; t++) ops.push(ins(['tracks'], { id: uid('t'), name: `Track ${t + 1}`, color: color(t), mute: false }));

  // canais dos áudios
  const taken = new Set(p.channels.map((c) => c.insert));
  const byPath = new Map<string, string>();
  for (const c of p.channels) if (c.type === 'audio' && typeof c.params.sample === 'string' && c.params.sample) byPath.set(c.params.sample, c.id);
  const exists = (id?: string) => !!id && p.channels.some((c) => c.id === id && c.type === 'audio');
  for (const it of p.audios ?? []) if (exists(it.channel)) for (const k of [it.path, it.original, it.edited]) if (k) byPath.set(k, it.channel!);
  let n = p.channels.length;
  const make = (path: string, name: string, insertHint?: number): string => {
    const id = uid('c');
    let insert = insertHint && insertHint > 0 ? insertHint : freeInsert(p, taken);
    if (insert > 0) {
      taken.add(insert);
      if (!insertHint) ops.push(set(['mixer', insert, 'name'], name));
    }
    const ch: Channel = { id, name, color: color(n++), type: 'audio', params: { sample: path }, volume: 0.78, pan: 0, pitch: 0, mute: false, insert, effects: [] };
    ops.push(ins(['channels'], ch));
    byPath.set(path, id);
    return id;
  };
  for (const it of p.audios ?? []) {
    if (exists(it.channel)) continue;
    const id = byPath.get(it.path) ?? byPath.get(it.original) ?? make(it.path, it.name);
    for (const k of [it.path, it.original, it.edited]) if (k) byPath.set(k, id);
    ops.push(set(['audios', it.id, 'channel'], id));
  }
  for (const c of p.clips) {
    // prévias da gravação em andamento ("live:"): ganham canal só quando viram arquivo
    if (c.kind !== 'audio' || !c.sample || c.sample.startsWith('live:') || exists(c.channel)) continue;
    const id = byPath.get(c.sample) ?? make(c.sample, fileLabel(c.sample), c.insert);
    ops.push(set(['clips', c.id, 'channel'], id));
  }
  return ops;
}

/**
 * Ops de um canal de áudio novo (com um insert livre com o nome dele).
 * Usado pela gravação, que põe todos os takes de uma vez no mesmo canal.
 */
export function newAudioChannel(p: Project, name: string, sample: string, extra: Partial<Channel> = {}): { id: string; ops: Op[] } {
  const ops: Op[] = [];
  const taken = new Set(p.channels.map((c) => c.insert));
  const id = uid('c');
  const insert = freeInsert(p, taken);
  if (insert > 0) ops.push(set(['mixer', insert, 'name'], name));
  const ch: Channel = { id, name, color: color(p.channels.length), type: 'audio', params: { sample }, volume: 0.78, pan: 0, pitch: 0, mute: false, insert, effects: [], ...extra };
  ops.push(ins(['channels'], ch));
  return { id, ops };
}

/** Roda completeOps até não faltar nada (a limpeza vem numa passada, o resto na seguinte). */
export function completeAll(p: Project, apply: (p: Project, ops: Op[]) => Project): { project: Project; ops: Op[] } {
  const all: Op[] = [];
  for (let i = 0; i < 4; i++) {
    const ops = completeOps(p);
    if (!ops.length) break;
    p = apply(p, ops);
    all.push(...ops);
  }
  return { project: p, ops: all };
}
