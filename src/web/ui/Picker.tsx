// Lista ao lado da playlist: os patterns. Áudios e automações ficam no rack de canais
// (filtro de tipo). A largura muda arrastando a borda direita (fica salva).

import { useRef, useState } from 'preact/hooks';
import { useApp, selectPattern, act, openWindow } from '../state';
import * as A from '../../core/actions';
import { askText, askConfirm } from './Dialog';
import { ContextMenu } from './widgets';
import { usePref } from '../prefs';

export function Picker() {
  const s = useApp();
  const p = s.project;
  const [w, setW] = usePref('picker.w', 200);
  const box = useRef<HTMLDivElement>(null);
  const [menu, setMenu] = useState<{ x: number; y: number; id: string } | null>(null);
  const openPattern = (id: string) => {
    selectPattern(id);
    openWindow('rack');
  };
  const patMenu = (id: string): [string, () => void][] => {
    const pt = p.patterns.find((x) => x.id === id);
    if (!pt) return [];
    return [
      ['Abrir no rack', () => openPattern(id)],
      [
        'Renomear…',
        async () => {
          const n = await askText({ title: 'Renomear pattern', label: 'Nome', value: pt.name, ok: 'Renomear' });
          if (n) act(A.updatePattern, { pattern: id, name: n });
        },
      ],
      [
        'Clonar',
        () => {
          const r = act(A.duplicatePattern, { pattern: id });
          if (r) selectPattern(r.id);
        },
      ],
      [
        'Excluir',
        async () => {
          const n = p.clips.filter((c) => c.patternId === id).length;
          if (await askConfirm({ title: `Excluir ${pt.name}?`, message: n ? `As notas e os ${n} clipe${n > 1 ? 's' : ''} dele na playlist também saem.` : 'As notas dele também saem.', ok: 'Excluir', danger: true })) act(A.removePattern, { pattern: id });
        },
      ],
    ];
  };
  const resize = (e: PointerEvent) => {
    e.preventDefault();
    const el = e.currentTarget as HTMLElement;
    el.setPointerCapture(e.pointerId);
    const x0 = e.clientX, w0 = w;
    const move = (ev: PointerEvent) => {
      const nw = Math.max(130, Math.min(460, w0 + ev.clientX - x0));
      if (box.current) box.current.style.width = `${nw}px`;
    };
    const up = (ev: PointerEvent) => {
      el.removeEventListener('pointermove', move);
      el.removeEventListener('pointerup', up);
      setW(Math.max(130, Math.min(460, w0 + ev.clientX - x0)));
    };
    el.addEventListener('pointermove', move);
    el.addEventListener('pointerup', up);
  };
  return (
    <div class="picker" ref={box} style={{ width: `${w}px` }}>
      <div class="picker-scroll">
        <div class="picker-head">Patterns</div>
        {p.patterns.map((pt) => (
          <button
            class={`pk ${pt.id === s.patternId && !s.brush ? 'on' : ''}`}
            style={{ borderLeftColor: pt.color }}
            onClick={() => selectPattern(pt.id)}
            data-hint="Clique escolhe o pattern que o lápis pinta · duplo clique abre no rack · botão direito: renomear, clonar, excluir"
            onDblClick={() => openPattern(pt.id)}
            onContextMenu={(e) => {
              e.preventDefault();
              setMenu({ x: e.clientX, y: e.clientY, id: pt.id });
            }}
          >
            {pt.name}
          </button>
        ))}
        <button
          class="pk pk-add"
          data-hint="Novo pattern"
          onClick={() => {
            const r = act(A.addPattern, {});
            if (r) selectPattern(r.id);
          }}
        >
          + pattern
        </button>
      </div>
      <div class="picker-grip" onPointerDown={resize as any} data-hint="Arraste para mudar a largura da lista" />
      {menu && <ContextMenu x={menu.x} y={menu.y} items={patMenu(menu.id)} onClose={() => setMenu(null)} />}
    </div>
  );
}
