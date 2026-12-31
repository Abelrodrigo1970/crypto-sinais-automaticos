/**
 * RCM150 — cálculo puro (sem BD), com a mesma semântica do backtest em Python (scratchpad rs/strats.py, rma):
 *   universo da semana = as N moedas com maior variação do rácio moeda/BTC nos `universeDays` dias até ao fecho
 *   de domingo (segunda-feira 00h UTC); entrada = sinal da Rel. Momentum Accel na vela diária, com a moeda positiva
 *   contra o BTC em `filterDays` dias.
 */
import type { Candle } from '../marketData';
import { rma } from './rma';

export const DAY = 86_400_000;
/** Velas diárias usadas por moeda (a KAMA de 30 dias precisa de histórico para estabilizar) */
export const BARS = 400;

export type RcmParams = { universeTop: number; universeDays: number; filterDays: number; atrStop: number; atrPeriod: number };

/** Variação do rácio moeda/BTC entre o fecho da vela `t` e o da vela `t − days` (ex.: 0,05 = +5%) */
export function vsBtc(c: Map<number, number>, btc: Map<number, number>, t: number, days: number): number | null {
  const a = c.get(t), a0 = c.get(t - days * DAY), b = btc.get(t), b0 = btc.get(t - days * DAY);
  if (!a || !a0 || !b || !b0) return null;
  return a / b / (a0 / b0) - 1;
}

/** Segunda-feira 00:00 UTC da semana a que pertence o instante `t` */
export function mondayOf(t: number): number {
  const d = new Date(t);
  const dow = (d.getUTCDay() + 6) % 7; // segunda = 0
  return Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate()) - dow * DAY;
}

/**
 * Universo da semana e sinais de entrada na vela diária `lastBar` (abertura, ms), a partir das velas diárias fechadas.
 * Universo: força contra o BTC no fecho de domingo (vela que abre na véspera da segunda-feira 00h UTC da semana do sinal).
 */
export function selectEntries<T extends { symbol: string }>(
  btcC: Candle[],
  loaded: ReadonlyArray<readonly [T, Candle[]]>,
  lastBar: number,
  params: RcmParams
) {
  const rp = { ...rma.defaultParams, atrStop: params.atrStop, atrPeriod: params.atrPeriod, regimeSma: 0 };
  const btc = new Map(btcC.map((c) => [c.timestamp, c.close]));
  const weekBar = mondayOf(lastBar) - DAY;
  const universe = loaded
    .filter(([, c]) => c.length > 0)
    .map(([p, c]) => ({ p, c, m: new Map(c.map((x) => [x.timestamp, x.close])) }))
    .map((x) => ({ ...x, rsU: vsBtc(x.m, btc, weekBar, params.universeDays) }))
    .filter((x): x is typeof x & { rsU: number } => x.rsU !== null)
    .sort((a, b) => b.rsU - a.rsU)
    .slice(0, params.universeTop);
  const entries: Array<{ p: T; c: Candle[]; rsU: number; rsF: number; sig: NonNullable<ReturnType<typeof rma.evaluate>> }> = [];
  for (const x of universe) {
    const upto = x.c.filter((k) => k.timestamp <= lastBar);
    if (upto.length < 60 || upto[upto.length - 1].timestamp !== lastBar) continue;
    const rsF = params.filterDays > 0 ? vsBtc(x.m, btc, lastBar, params.filterDays) : 1;
    if (rsF === null || rsF <= 0) continue;
    const sig = rma.evaluate({ symbol: x.p.symbol, asset: undefined as never, candles: upto.slice(-BARS), params: rp });
    if (sig) entries.push({ p: x.p, c: upto, rsU: x.rsU, rsF, sig });
  }
  return { universe, entries, weekBar };
}

