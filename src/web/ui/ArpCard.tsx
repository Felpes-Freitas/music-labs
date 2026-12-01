// Arpejador na aba de configurações (engrenagem) de qualquer instrumento: tocar mais de uma
// nota ao mesmo tempo (teclado, piano roll ou pattern) vira um arpejo no ritmo da música.
// O trabalho é da engine (core/arp.ts); aqui só os ajustes do canal.

import type { Channel } from '../../core/model';
import { ARP_MODES, ARP_RATES, arpSettings, type ArpSettings } from '../../core/arp';
import { set } from '../../core/ops';
import { edit, previewEdit } from '../state';
import { Knob } from './widgets';

export function ArpCard({ ch }: { ch: Channel }) {
  const a = arpSettings(ch.arp);
  const path = ['channels', ch.id, 'arp'];
  const put = (patch: Partial<ArpSettings>, final = true) => (final ? edit : previewEdit)([set(path, { ...a, ...patch })], 'Arpejador');
  return (
    <section class={`gear-card arp-card ${a.on ? 'on' : ''}`}>
      <div class="gear-row">
        <h4>Arpejador</h4>
        <label class="arp-switch" data-hint="Com o arpejador ligado, notas tocadas juntas viram um arpejo (ao vivo e na música)">
          <input type="checkbox" checked={a.on} onChange={() => put({ on: !a.on })} />
          {a.on ? 'Ligado' : 'Desligado'}
        </label>
      </div>
      <div class={`arp-body ${a.on ? '' : 'off'}`}>
        <div class="gear-row">
          <span class="arp-label">Direção</span>
          <div class="seg arp-seg">
            {ARP_MODES.map(([m, label, hint]) => (
              <button class={a.mode === m ? 'on' : ''} data-hint={hint} onClick={() => put({ mode: m })}>
                {label}
              </button>
            ))}
          </div>
        </div>
        <div class="gear-row">
          <span class="arp-label">Oitavas</span>
          <div class="seg arp-seg">
            {[1, 2, 3, 4].map((o) => (
              <button class={a.octaves === o ? 'on' : ''} data-hint={o === 1 ? 'Só as notas tocadas' : `Repete o acorde ${o - 1} oitava${o > 2 ? 's' : ''} acima (para baixo: começa lá em cima)`} onClick={() => put({ octaves: o })}>
                {o}
              </button>
            ))}
          </div>
        </div>
        <div class="gear-row">
          <span class="arp-label">Velocidade</span>
          <div class="seg arp-seg">
            {ARP_RATES.map(([r, label]) => (
              <button class={a.rate === r ? 'on' : ''} data-hint={`${r} nota${r > 1 ? 's' : ''} por tempo, no BPM da música`} onClick={() => put({ rate: r })}>
                {label}
              </button>
            ))}
          </div>
          <Knob
            size={26}
            label="Gate"
            value={a.gate}
            min={0.05}
            max={1}
            def={0.6}
            format={(v) => `${Math.round(v * 100)}%`}
            title="Duração de cada nota do arpejo (em relação ao passo): curto = staccato, 100% = ligado"
            onInput={(v) => put({ gate: v }, false)}
            onCommit={(v) => put({ gate: v })}
          />
        </div>
      </div>
    </section>
  );
}
