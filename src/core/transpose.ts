// Tom geral da música (o knob de tom do master): muda o tom de tudo sem mudar o andamento.
//
// - Instrumentos virtuais: a engine soma os semitons às notas na hora de tocar (nada muda nos
//   patterns), então o sampler usa as amostras da outra região e o sintetizador só toca outras
//   teclas — o som não perde qualidade. A parte fracionária (cents) vira afinação fina.
// - Canais de áudio (gravações, clipes): pitch shifting em tempo real sem mudar a duração.
// - Bateria, Soundpad e samples de percussão não mudam de tom (cada canal pode trocar isso).

import type { Channel, Project } from './model.js';

export const TRANSPOSE_MIN = -12;
export const TRANSPOSE_MAX = 12;
/** Alvo da automação do tom geral (como o do BPM). */
export const TRANSPOSE_TARGET = { path: ['transpose'], min: TRANSPOSE_MIN, max: TRANSPOSE_MAX, label: 'Tom geral' };

const DRUM_WORDS = /(^|[\s_\-/\\.()[\]])(kicks?|snares?|hats?|hi-?hats?|claps?|perc\w*|drums?|bateria|cymbals?|crash|ride|toms?|rims?\w*|shakers?|tamb\w*|cowbell|congas?|bongos?|snaps?|808\s*kick|bd|sd|hh|oh|ch)(?=$|[\s_\-/\\.()[\]\d])/i;

/** O nome/caminho de um sample parece de bateria ou percussão? */
export const looksLikeDrum = (path: string) => DRUM_WORDS.test(path);

/** O canal muda de tom com o tom geral? */
export function followsTranspose(ch: Channel): boolean {
  if (ch.ignoreTranspose !== undefined) return !ch.ignoreTranspose;
  return transposeDefault(ch);
}

/** O padrão do canal (sem a escolha do usuário). */
export function transposeDefault(ch: Channel): boolean {
  if (ch.type === 'pads' || ch.type === 'drum') return false;
  if (ch.type === 'sampler') return !looksLikeDrum(String(ch.params.sample ?? ''));
  return true;
}

/** Tom geral salvo no projeto, limitado à faixa do knob. */
export const projectTranspose = (p: Pick<Project, 'transpose'>) => Math.max(TRANSPOSE_MIN, Math.min(TRANSPOSE_MAX, p.transpose ?? 0));

/** "+2", "−3", "+1,50" (semitons). */
export function transposeLabel(t: number): string {
  if (Math.abs(t) < 0.005) return '0';
  const s = Math.abs(t - Math.round(t)) < 0.005 ? String(Math.abs(Math.round(t))) : Math.abs(t).toFixed(2).replace('.', ',');
  return `${t > 0 ? '+' : '−'}${s}`;
}
