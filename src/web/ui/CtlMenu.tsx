// Botão direito num knob/fader: automação e Controladores (o volume de um som movendo o
// parâmetro em tempo real). Também o painel de profundidade e o "fantasma" que mostra
// onde o parâmetro está agora, movido pelo Controlador.

import { useEffect, useRef } from 'preact/hooks';
import type { AutoTarget, Project } from '../../core/model';
import * as K from '../../core/controllers';
import { audio } from '../audio';
import { act, previewEdit, state } from '../state';
import { createAutomation } from '../autos';
import { Knob, type MenuItem } from './widgets';

/** Itens do menu de um parâmetro: criar automação + Controladores. */
export function paramMenuItems(t: AutoTarget, openDepth: () => void): MenuItem[] {
  const p = state.project;
  const ctls = K.listControllers(p);
  const mine = K.linksOf(p, t.path);
  const sub: MenuItem[] = ctls.map((c) => ({
    label: `${c.label}${c.enabled ? '' : ' (desligado)'}`,
    hint: c.input === 'live' ? 'Segue o volume da entrada ao vivo (microfone)' : `Segue o volume que passa por ${c.insert !== undefined ? `o insert ${c.insert}` : 'este canal'}`,
    on: mine.some((l) => l.source === c.id),
    run: () => {
      if (act(K.linkController, { source: c.id, target: t })) openDepth();
    },
  }));
  if (sub.length) sub.push({ label: '', sep: true });
  sub.push({
    label: 'Novo: entrada ao vivo (microfone)',
    hint: 'Põe um Controlador num insert livre ouvindo o microfone e liga este knob a ele',
    run: () => {
      if (act(K.newLiveController, { target: t })) openDepth();
    },
  });
  const items: MenuItem[] = [
    { label: 'Criar automação…', run: () => createAutomation(t) },
    { label: 'Ligar ao controlador', sub },
  ];
  if (mine.length) {
    items.push({ label: 'Profundidade do controlador…', run: openDepth });
    items.push({ label: 'Desligar do controlador', run: () => act(K.unlinkController, { path: t.path }) });
  }
  return items;
}

/** Painel flutuante: profundidade de cada Controlador ligado a este parâmetro. */
export function DepthPanel(p: { x: number; y: number; target: AutoTarget; onClose: () => void }) {
  const ref = useRef<HTMLDivElement>(null);
  useEffect(() => {
    const down = (e: PointerEvent) => !ref.current?.contains(e.target as Node) && p.onClose();
    const key = (e: KeyboardEvent) => e.key === 'Escape' && p.onClose();
    setTimeout(() => window.addEventListener('pointerdown', down), 0);
    window.addEventListener('keydown', key);
    return () => {
      window.removeEventListener('pointerdown', down);
      window.removeEventListener('keydown', key);
    };
  }, []);
  const links = K.linksOf(state.project, p.target.path);
  const ctls = K.listControllers(state.project);
  if (!links.length) {
    setTimeout(p.onClose, 0);
    return null;
  }
  const x = Math.min(p.x, window.innerWidth - 260), y = Math.min(p.y, window.innerHeight - 60 - links.length * 70);
  return (
    <div class="ctl-panel" ref={ref} style={{ left: `${Math.max(4, x)}px`, top: `${Math.max(4, y)}px` }}>
      <div class="ctl-title">{p.target.label}</div>
      {links.map((l) => (
        <div class="ctl-row">
          <Knob
            size={34}
            value={l.depth}
            min={-1}
            max={1}
            def={-0.5}
            bipolar
            label="Profundidade"
            format={(v) => `${v > 0 ? '+' : ''}${Math.round(v * 100)}%`}
            onInput={(v) => previewEdit(K.setLinkDepth(state.project, { link: l.id, depth: v }).ops)}
            onCommit={(v) => act(K.setLinkDepth, { link: l.id, depth: v })}
          />
          <div class="ctl-src">
            <span>{ctls.find((c) => c.id === l.source)?.label ?? '(removido)'}</span>
            <small>{l.depth < 0 ? 'abaixa quando o som entra' : 'sobe quando o som entra'}</small>
          </div>
          <button data-hint="Desligar este controlador" onClick={() => act(K.unlinkController, { link: l.id })}>
            ×
          </button>
        </div>
      ))}
    </div>
  );
}

/** Posição normalizada (0..1) do parâmetro agora, movida pelos Controladores; null sem nada ligado. */
export function liveNorm(p: Project, t: { path: (string | number)[]; min: number; max: number; log?: boolean }, value: number): number | null {
  const links = K.linksOf(p, t.path);
  if (!links.length) return null;
  const ctl = audio.status.ctl;
  const log = !!t.log && t.min > 0;
  let n = log ? Math.log(Math.max(t.min, value) / t.min) / Math.log(t.max / t.min) : (value - t.min) / (t.max - t.min || 1);
  const base = n;
  for (const l of links) n += l.depth * (ctl?.[l.source] ?? 0);
  return Math.max(Math.min(0, base), Math.min(Math.max(1, base), n));
}

/**
 * Chama `draw` a cada quadro com a posição ao vivo enquanto o parâmetro estiver ligado a
 * um Controlador (sem re-renderizar o componente).
 */
export function useLiveCtl(t: { path: (string | number)[]; min: number; max: number; log?: boolean } | undefined, value: number, draw: (norm: number | null) => void) {
  const key = t ? t.path.join('/') : '';
  const linked = !!t && K.linksOf(state.project, t.path).length > 0;
  const cur = useRef({ value, draw });
  cur.current = { value, draw };
  useEffect(() => {
    if (!linked || !t) {
      draw(null);
      return;
    }
    let raf = 0;
    const tick = () => {
      cur.current.draw(liveNorm(state.project, t, cur.current.value));
      raf = requestAnimationFrame(tick);
    };
    raf = requestAnimationFrame(tick);
    return () => {
      cancelAnimationFrame(raf);
      cur.current.draw(null);
    };
  }, [key, linked]);
  return linked;
}

/** Dentro do Controlador: o nível de agora e os knobs ligados a ele. */
export function FollowerInfo(p: { id: string }) {
  const bar = useRef<HTMLDivElement>(null);
  useEffect(() => {
    let raf = 0;
    const tick = () => {
      if (bar.current) bar.current.style.width = `${Math.round((audio.status.ctl?.[p.id] ?? 0) * 100)}%`;
      raf = requestAnimationFrame(tick);
    };
    raf = requestAnimationFrame(tick);
    return () => cancelAnimationFrame(raf);
  }, [p.id]);
  const links = (state.project.links ?? []).filter((l) => l.source === p.id);
  return (
    <div class="ctl-info">
      <div class="ctl-meter" data-hint="Nível que o Controlador está mandando agora (ajuste Sensibilidade e Piso)">
        <div ref={bar} />
      </div>
      <div class="ctl-links">
        {links.length ? (
          links.map((l) => (
            <div class="ctl-link">
              <span>→ {l.target.label}</span>
              <b>{`${l.depth > 0 ? '+' : ''}${Math.round(l.depth * 100)}%`}</b>
              <button data-hint="Desligar" onClick={() => act(K.unlinkController, { link: l.id })}>
                ×
              </button>
            </div>
          ))
        ) : (
          <div class="hint">Nenhum knob ligado. Botão direito em qualquer knob (ou no fader do mixer) → Ligar ao controlador.</div>
        )}
      </div>
    </div>
  );
}
