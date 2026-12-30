/**
 * Cálculo puro da vela_de_fundo (sem BD nem rede), igual ao backtest de 28/12/2026
 * (840 perpétuos Bybit, 2025–2026, velas de 1h, stop 2× C1, alvo 6× C1, sem filtros, sem limite de stop):
 *
 * - C1: vela cujo mínimo fica abaixo dos mínimos das `lookN` velas anteriores (novo fundo).
 * - Entrada: ordem stop no máximo de C1, válida só na vela seguinte (k = C1 + 1).
 *   Executa se o máximo de k passa o máximo de C1, ao preço max(abertura de k, máximo de C1).
 * - Stop: mínimo de C1 − slMult × tamanho de C1. Alvo: entrada + tpMult × tamanho de C1.
 * - Saídas verificadas a partir da vela seguinte à de entrada; o stop é testado antes do alvo
 *   (sai a min(stop, abertura) quando abre abaixo do stop; o alvo sai ao preço do alvo).
 * - Uma posição de cada vez por moeda: nova entrada só numa vela posterior à vela de saída.
 * - Filtro opcional (30/12/2026): C1 só conta se o seu mínimo estiver ≥ dropPct% abaixo do máximo das dropHours velas anteriores.
 */

export interface Bar {
  timestamp: number;
  open: number;
  high: number;
  low: number;
  close: number;
}

export interface VfParams {
  lookN: number;
  slMult: number;
  tpMult: number;
  /** Stop máximo em % da entrada (0 = sem limite) */
  slMax: number;
  /** Só aceita C1 se o mínimo de C1 estiver pelo menos dropPct% abaixo do máximo das dropHours velas anteriores (0 = sem filtro) */
  dropPct?: number;
  dropHours?: number;
}

export interface VfEntry {
  c1Index: number;
  entryIndex: number;
  entry: number;
  stop: number;
  target: number;
  c1Low: number;
  c1High: number;
}

export interface VfExit {
  index: number;
  price: number;
  reason: 'stop' | 'alvo';
}

/** Entrada com C1 no índice i (a vela de entrada i + 1 tem de existir), ou null */
export function entryAt(bars: Bar[], i: number, p: VfParams): VfEntry | null {
  const k = i + 1;
  if (i < p.lookN || k >= bars.length) return null;
  let prevLow = Infinity;
  for (let j = i - p.lookN; j < i; j++) prevLow = Math.min(prevLow, bars[j].low);
  const c1 = bars[i];
  if (!(c1.low < prevLow)) return null;
  if (!(bars[k].high > c1.high)) return null;
  if (p.dropPct && p.dropPct > 0) {
    const h = p.dropHours && p.dropHours > 0 ? p.dropHours : 24;
    let hh = 0;
    for (let j = Math.max(0, i - h); j < i; j++) hh = Math.max(hh, bars[j].high);
    if (!(hh > 0) || (1 - c1.low / hh) * 100 < p.dropPct) return null;
  }
  const rng = c1.high - c1.low;
  if (!(rng > 0)) return null;
  const entry = Math.max(bars[k].open, c1.high);
  const stop = c1.low - p.slMult * rng;
  if (!(stop > 0)) return null;
  if (p.slMax > 0 && ((entry - stop) / entry) * 100 > p.slMax) return null;
  return { c1Index: i, entryIndex: k, entry, stop, target: entry + p.tpMult * rng, c1Low: c1.low, c1High: c1.high };
}

/** Primeira saída depois da vela `fromIndex` (exclusive), ou null se ainda está aberta */
export function findExit(bars: Bar[], fromIndex: number, stop: number, target: number): VfExit | null {
  for (let t = fromIndex + 1; t < bars.length; t++) {
    const b = bars[t];
    if (b.low <= stop) return { index: t, price: Math.min(stop, b.open), reason: 'stop' };
    if (b.high >= target) return { index: t, price: target, reason: 'alvo' };
  }
  return null;
}

/** Resultado em USD de uma posição de `usd` com taxa `feePct` (%) por lado */
export function pnlUsd(entry: number, exit: number, usd: number, feePct: number): number {
  const q = usd / entry;
  return (exit - entry) * q - (feePct / 100) * (entry + exit) * q;
}
