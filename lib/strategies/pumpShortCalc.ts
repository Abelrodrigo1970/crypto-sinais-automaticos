/**
 * pump_short5% — cálculo puro (sem BD), igual ao backtest de 01/01/2027 (alertas do pump-alert de 26/12 a 01/01):
 *   1) Alerta (regra do pump-alert, velas de 5m fechadas): subida ≥ 8% na última hora, só na vela em que passa o
 *      limite; volume da última hora ≥ 4× a mediana do volume por hora dos ~8 dias anteriores; as 24h antes do
 *      arranque com variação < 10%; volume 24h ≥ 1 M$ e variação 24h ≥ 4%.
 *   2) Entrada: short (ordem limite) quando o preço sobe mais `triggerPct` % acima do preço do alerta, até
 *      `waitHours` horas depois do alerta.
 *   3) Saída: stop `slPct` % acima da entrada; metade a `tp1Pct` % de lucro; o resto a `tp2Pct` % ou ao fim
 *      de `maxHours` horas. Na vela da entrada só conta o stop (pior caso), como no backtest.
 */
import type { Candle } from '../marketData';

export const M5 = 5 * 60_000;
export const H = 3_600_000;

export type PumpShortParams = {
  pumpPct: number;
  volMult: number;
  calmPct: number;
  minTurnover24h: number;
  min24hPct: number;
  triggerPct: number;
  waitHours: number;
  slPct: number;
  tp1Pct: number;
  tp1Frac: number;
  tp2Pct: number;
  maxHours: number;
};

export type PumpAlert = { barTime: number; price: number; rise1h: number; volX: number; pre24: number };

const median = (a: number[]) => {
  const s = [...a].sort((x, y) => x - y);
  return s.length ? s[Math.floor(s.length / 2)] : 0;
};

/**
 * Alertas nas velas de 5m com abertura ≥ fromTs. `c5`: velas de 5m fechadas, antigas primeiro (pelo menos 24h
 * antes de fromTs). `h1`: velas de 1h, antigas primeiro (pelo menos ~9 dias antes de fromTs).
 */
export function detectAlerts(c5: Candle[], h1: Candle[], fromTs: number, p: PumpShortParams): PumpAlert[] {
  const out: PumpAlert[] = [];
  const q = (x: Candle) => x.turnover ?? 0;
  for (let k = 289; k < c5.length; k++) {
    if (c5[k].timestamp < fromTs) continue;
    const rNow = c5[k].close / c5[k - 12].close - 1;
    const rPrev = c5[k - 1].close / c5[k - 13].close - 1;
    if (!(rNow >= p.pumpPct / 100 && rPrev < p.pumpPct / 100)) continue;
    let q24 = 0;
    for (let j = k - 287; j <= k; j++) q24 += q(c5[j]);
    if (q24 < p.minTurnover24h) continue;
    if (c5[k].close / c5[k - 288].close - 1 < p.min24hPct / 100) continue;
    let vol1h = 0;
    for (let j = k - 11; j <= k; j++) vol1h += q(c5[j]);
    // como o pump-alert: as 200 velas de 1h mais recentes no momento (a primeira ainda em formação), sem as 3 primeiras
    const closeT = c5[k].timestamp + M5;
    const curH = Math.floor(closeT / H) * H;
    const hs = h1.filter((x) => x.timestamp <= curH).slice(-200).reverse();
    const med = median(hs.slice(3).map(q));
    if (!(med > 0) || vol1h / med < p.volMult) continue;
    const tStart = c5[k - 12].timestamp;
    const ref = hs.find((x) => x.timestamp <= tStart - 24 * H);
    const pre24 = ref ? c5[k - 12].close / ref.close - 1 : 0;
    if (pre24 >= p.calmPct / 100) continue;
    out.push({ barTime: c5[k].timestamp, price: c5[k].close, rise1h: rNow, volX: vol1h / med, pre24 });
  }
  return out;
}

/** Primeira vela de 5m depois do alerta em que o máximo chega ao nível de entrada (até waitHours). */
export function findFill(c5: Candle[], alert: PumpAlert, p: PumpShortParams): { time: number; price: number } | null {
  const lvl = alert.price * (1 + p.triggerPct / 100);
  for (const x of c5) {
    if (x.timestamp <= alert.barTime) continue;
    if (x.timestamp >= alert.barTime + p.waitHours * H) break;
    if (x.high >= lvl) return { time: x.timestamp, price: Math.max(x.open, lvl) };
  }
  return null;
}

export type ShortState = {
  closed: boolean;
  tp1Hit: boolean;
  tp1At?: number;
  exitPrice?: number; // preço médio de saída
  exitAt?: number;
  reason?: string;
  resultPct?: number; // % na direção do short, sem custos
  lastPrice: number;
};

/** Reproduz o trade nas velas de 5m a partir da vela da entrada (inclusive). */
export function manageShort(c5: Candle[], fill: { time: number; price: number }, p: PumpShortParams, now = Date.now()): ShortState {
  const e = fill.price;
  const SL = e * (1 + p.slPct / 100), T1 = e * (1 - p.tp1Pct / 100), T2 = e * (1 - p.tp2Pct / 100);
  const end = fill.time + p.maxHours * H;
  let left = 1, gain = 0, exitSum = 0, tp1Hit = false, tp1At: number | undefined, last = e;
  const take = (frac: number, x: number) => {
    gain += frac * (1 - x / e) * 100;
    exitSum += frac * x;
    left -= frac;
  };
  const done = (reason: string, at: number): ShortState => ({ closed: true, tp1Hit, tp1At, exitPrice: exitSum, exitAt: at, reason, resultPct: gain, lastPrice: last });
  for (const x of c5) {
    if (x.timestamp < fill.time) continue;
    if (x.timestamp >= end) break;
    last = x.close;
    if (x.high >= SL) {
      take(left, SL);
      return done(tp1Hit ? `${p.tp1Pct}% em metade e stop ${p.slPct}% no resto` : `stop ${p.slPct}%`, x.timestamp + M5);
    }
    if (x.timestamp === fill.time) continue; // na vela da entrada só conta o stop
    if (!tp1Hit && x.low <= T1) {
      take(p.tp1Frac, T1);
      tp1Hit = true;
      tp1At = x.timestamp + M5;
    }
    if (tp1Hit && x.low <= T2) {
      take(left, T2);
      return done(`alvos ${p.tp1Pct}% e ${p.tp2Pct}%`, x.timestamp + M5);
    }
  }
  if (now >= end) {
    take(left, last);
    return done(`${p.maxHours}h${tp1Hit ? ` (metade a ${p.tp1Pct}%)` : ''}`, end);
  }
  return { closed: false, tp1Hit, tp1At, lastPrice: last };
}
