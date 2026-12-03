// Controladores: o efeito `follower` segue o volume de um som (insert, canal ou a entrada
// ao vivo) e move, em tempo real, os knobs ligados a ele (`Project.links`). É o "a voz
// abaixa os graves da batida": Controlador no insert da voz, knob de graves do EQ da
// batida ligado a ele com profundidade negativa.

import { uid, type AutoTarget, type CtlLink, type Project } from './model.js';
import { EFFECTS } from './registry.js';
import { ins, rem, set } from './ops.js';
import { addEffect, autoTarget, channelRef, insertRef, updateInsert, type ActionResult, type AutoDescriptor } from './actions.js';

export interface ControllerInfo {
  id: string;
  /** Onde ele está: insert do mixer ou canal. */
  insert?: number;
  channel?: string;
  /** Rótulo para menus ("Controlador · Voz"). */
  label: string;
  input: 'insert' | 'live';
  enabled: boolean;
}

/** Todos os Controladores do projeto (nos inserts do mixer e nos efeitos dos canais). */
export function listControllers(p: Project): ControllerInfo[] {
  const out: ControllerInfo[] = [];
  const many = (n: number) => (n > 1 ? ` ${n}` : '');
  p.mixer.forEach((m, i) => {
    let k = 0;
    for (const e of m.effects)
      if (e.type === 'follower') {
        const live = e.params.input === 'Entrada ao vivo';
        out.push({ id: e.id, insert: i, label: `${live ? 'Entrada ao vivo' : m.name || `Insert ${i}`}${many(++k)}`, input: live ? 'live' : 'insert', enabled: e.enabled });
      }
  });
  for (const ch of p.channels) {
    let k = 0;
    for (const e of ch.effects ?? [])
      if (e.type === 'follower') {
        const live = e.params.input === 'Entrada ao vivo';
        out.push({ id: e.id, channel: ch.id, label: `${live ? 'Entrada ao vivo' : ch.name}${many(++k)}`, input: live ? 'live' : 'insert', enabled: e.enabled });
      }
  }
  return out;
}

/** Algum Controlador ligado ouvindo a entrada ao vivo? (a interface abre o microfone) */
export const wantsLiveInput = (p: Project) => listControllers(p).some((c) => c.enabled && c.input === 'live');

/** Ligações de um knob (pelo caminho do parâmetro). */
export const linksOf = (p: Project, path: (string | number)[]) => (p.links ?? []).filter((l) => l.target.path.join('/') === path.join('/'));

/**
 * Acha um Controlador por id do efeito, número/nome de insert ou nome de canal
 * (o primeiro Controlador de lá).
 */
export function controllerRef(p: Project, ref: string | number): ControllerInfo {
  const all = listControllers(p);
  const byId = all.find((c) => c.id === ref);
  if (byId) return byId;
  try {
    const i = insertRef(p, ref);
    const c = all.find((x) => x.insert === i);
    if (c) return c;
  } catch {}
  try {
    const ch = channelRef(p, String(ref));
    const c = all.find((x) => x.channel === ch.id);
    if (c) return c;
  } catch {}
  throw new Error(`Controlador "${ref}" não encontrado. ${all.length ? `Existentes: ${all.map((c) => `${c.id} (${c.label})`).join(', ')}` : 'Adicione um efeito "follower" (Controlador) num insert ou canal.'}`);
}

/**
 * Cria um Controlador ouvindo a entrada ao vivo (microfone) num insert livre, chamado
 * "Entrada ao vivo", e já liga o knob a ele. Um passo só de desfazer.
 */
export function newLiveController(p: Project, a: { target: AutoTarget; depth?: number }): ActionResult {
  let insert = -1;
  for (let i = 1; i < p.mixer.length; i++) {
    const m = p.mixer[i];
    if (!p.channels.some((c) => c.insert === i) && /^Insert \d+$/.test(m.name) && m.effects.length === 0 && !p.mixer.some((x, k) => k !== i && x.output === i)) {
      insert = i;
      break;
    }
  }
  if (insert < 0) throw new Error('Nenhum insert livre no mixer para o Controlador');
  const fx = addEffect(p, { insert, type: 'follower', params: { input: 'Entrada ao vivo' } });
  const fxId = (fx.result as { id: string }).id;
  const link: CtlLink = { id: uid('l'), source: fxId, target: a.target, depth: Math.max(-1, Math.min(1, a.depth ?? -0.5)) };
  return { ops: [...updateInsert(p, { insert, name: 'Entrada ao vivo' }).ops, ...fx.ops, ins(['links'], link)], result: { insert, controller: fxId, link: link.id } };
}

/** Liga (ou ajusta, se já ligado) um knob a um Controlador. depth -1..1; padrão -0,5 (abaixa). */
export function linkController(p: Project, a: { source: string; target: AutoTarget; depth?: number }): ActionResult {
  const src = controllerRef(p, a.source);
  if (['bpm', 'transpose'].includes(String(a.target.path[0])) && a.target.path.length === 1) throw new Error('BPM e tom geral não podem ser ligados a um Controlador');
  const depth = Math.max(-1, Math.min(1, a.depth ?? -0.5));
  const same = (p.links ?? []).find((l) => l.source === src.id && l.target.path.join('/') === a.target.path.join('/'));
  if (same) return { ops: [set(['links', same.id, 'depth'], depth)], result: { link: same.id, depth } };
  const link: CtlLink = { id: uid('l'), source: src.id, target: a.target, depth };
  return { ops: [ins(['links'], link)], result: { link: link.id, source: src.label, target: a.target.label, depth } };
}

export function setLinkDepth(p: Project, a: { link: string; depth: number }): ActionResult {
  const l = (p.links ?? []).find((x) => x.id === a.link);
  if (!l) throw new Error(`Ligação ${a.link} não encontrada`);
  return { ops: [set(['links', l.id, 'depth'], Math.max(-1, Math.min(1, a.depth)))] };
}

/** Desliga: uma ligação (link), todas de um knob (path) ou todas de um Controlador (source). */
export function unlinkController(p: Project, a: { link?: string; path?: (string | number)[]; source?: string }): ActionResult {
  const key = a.path?.join('/');
  const gone = (p.links ?? []).filter((l) => (a.link ? l.id === a.link : true) && (key ? l.target.path.join('/') === key : true) && (a.source ? l.source === a.source : true));
  if (!a.link && !key && !a.source) throw new Error('Informe link, path ou source');
  return { ops: gone.map((l) => rem(['links', l.id])), result: { removed: gone.length } };
}

/** Descrição das ligações (MCP). */
export function describeLinks(p: Project) {
  const all = listControllers(p);
  return (p.links ?? []).map((l) => ({ link: l.id, source: l.source, controller: all.find((c) => c.id === l.source)?.label ?? '(removido)', target: l.target.label, path: l.target.path, depth: l.depth }));
}

/**
 * Ação única do MCP: list | link | unlink | depth. O alvo é descrito como no
 * add_automation (channel/insert + effect + param).
 */
export function controller(p: Project, a: { action: 'list' | 'link' | 'unlink' | 'depth'; source?: string | number; link?: string; depth?: number } & Partial<AutoDescriptor>): ActionResult {
  if (a.action === 'list') return { ops: [], result: { controllers: listControllers(p), links: describeLinks(p) } };
  if (a.action === 'depth') return setLinkDepth(p, { link: String(a.link), depth: Number(a.depth) });
  const target = a.param ? autoTarget(p, a as AutoDescriptor) : undefined;
  if (a.action === 'link') {
    if (!target) throw new Error('Informe o alvo: channel ou insert (+ effect) e param');
    if (a.source === undefined) throw new Error('Informe source (id do Controlador, insert ou canal onde ele está, ou "live" para criar um ouvindo o microfone)');
    if (a.source === 'live') return newLiveController(p, { target, depth: a.depth });
    return linkController(p, { source: controllerRef(p, a.source).id, target, depth: a.depth });
  }
  return unlinkController(p, { link: a.link, path: target?.path, source: a.source !== undefined ? controllerRef(p, a.source).id : undefined });
}

export const FOLLOWER_LABEL = EFFECTS.follower.label;
