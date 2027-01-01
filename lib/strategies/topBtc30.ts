import { prisma } from '../db';
import { ensure4hBtcSnapshots } from '../btcPairsHistory';
import type { BtcPair } from '../btcPairs';
import type { PortfolioStrategyDefinition } from './types';

type Params = {
  /** Moedas na carteira */
  topN: number;
  /** Peso máximo de uma moeda (fração do valor da carteira); o excesso é vendido na troca */
  capWeight: number;
  /** Volume mínimo em 24h (USDT) */
  minTurnover24h: number;
  /** Horas UTC das trocas (têm de coincidir com as listas de 4h: 0, 4, 8, 12, 16, 20) */
  rebalanceHoursUtc: number[];
  excludeSymbols: string[];
  /** Quando muda no código, o motor repõe na BD os parâmetros de syncKeys */
  listVersion: string;
  syncKeys: string[];
};

const BYBIT = process.env.BYBIT_BASE_URL || 'https://api.bybit.com';
const HOUR = 3_600_000;
/** Capital de referência da carteira em papel: os pesos ficam em % deste valor inicial */
export const CAPITAL = 100;
/** Depois disto, a lista da troca já é velha: espera pela seguinte */
const MAX_DELAY_MS = 3 * HOUR;

export type Fill = { frac: number; price: number; at: number };
export type Info = Record<string, any> & { weightPct?: number; fills?: Fill[]; left?: number; lastRebalance?: number };

export const parse = (s: string | null): Info => {
  try {
    return JSON.parse(s || '{}');
  } catch {
    return {};
  }
};
const soldFrac = (i: Info) => (i.fills ?? []).reduce((a, f) => a + f.frac, 0);
/** Dinheiro já recebido das vendas parciais, em % do capital inicial */
export const fillProceeds = (i: Info, entry: number) => (i.weightPct ?? 0) * (i.fills ?? []).reduce((a, f) => a + (f.frac * f.price) / entry, 0);

/** Dinheiro em caixa (% do capital inicial), reconstruído a partir de todas as posições da estratégia (sem custos) */
export function cashOf(all: Array<{ status: string; extraInfo: string | null; entryPrice: number; resultPct: number | null }>): number {
  let cash = CAPITAL;
  for (const s of all) {
    const i = parse(s.extraInfo);
    const w = i.weightPct ?? 0;
    cash -= w;
    if (s.status === 'CLOSED') cash += w * (1 + (s.resultPct ?? 0) / 100);
    else cash += fillProceeds(i, s.entryPrice);
  }
  return cash;
}

export async function lastPrices(): Promise<Map<string, number>> {
  const res = await fetch(`${BYBIT}/v5/market/tickers?category=linear`, { cache: 'no-store' });
  if (!res.ok) throw new Error(`tickers HTTP ${res.status}`);
  const j = await res.json();
  return new Map((j.result?.list ?? []).map((t: any) => [t.symbol as string, parseFloat(t.lastPrice)]));
}

/**
 * Top 20 dos pares moeda/BTC pela variação de 30 dias (backtest 01/2025–12/2026, velas de 30m de 462 perpétuos,
 * scripts em backtest-dados/topbtc): trocas às 00h, 08h e 16h UTC; só vende as que saem do top e compra as que
 * entram com esse dinheiro (as que ficam não são reequilibradas); nenhuma moeda acima de 20% da carteira.
 * Backtest (sem reforço das que ficam): limite 20% +1225%, queda máxima 54%, 2025 +193%, 2026 +352% (BTC −48%);
 * com 15% dava +893% / 53%, com 25% +1110% / 57% (01/01/2027); sem stop (um stop de −30% no dia piorou sempre).
 * Viés de sobrevivência: moedas retiradas da Bybit não estão no backtest.
 */
export const topBtc30: PortfolioStrategyDefinition<Params> = {
  kind: 'portfolio',
  paperOnly: true,
  createActive: true,
  name: 'TOP20_BTC_30D',
  displayName: 'Top 20 pares BTC (30 dias)',
  description:
    'Carteira só em papel. Às 00h, 08h e 16h UTC usa a lista dos pares moeda/BTC (página Pares BTC) e ordena as moedas ' +
    'com volume 24h ≥ 1 M$ pela variação do rácio moeda/BTC em 30 dias. Fica com as 20 primeiras: vende só as que saíram ' +
    'do top 20 e compra as que entraram, dividindo por elas o dinheiro dessas vendas (as que ficam não são mexidas). ' +
    'Se uma moeda passar de 20% do valor da carteira, vende o excesso. Sem stop. ' +
    'Backtest 2025–2026: +1225%, queda máxima 54% (BTC −48%).',
  timeframe: '4h',
  defaultParams: {
    topN: 20,
    capWeight: 0.2,
    minTurnover24h: 1_000_000,
    rebalanceHoursUtc: [0, 8, 16],
    excludeSymbols: ['ETHBTCUSDT'],
    listVersion: 'cap20-2027-01-01',
    syncKeys: ['capWeight'],
  },

  async run(ctx) {
    // duas corridas do motor em paralelo compravam as entradas a dobrar (30/12 01:00): uma troca de cada vez
    if (running) {
      console.log(`[${topBtc30.name}] já há uma troca a correr; esta corrida não mexe`);
      return { opened: 0, closed: 0, updated: 0 };
    }
    running = rebalance(ctx);
    try {
      return await running;
    } finally {
      running = null;
    }
  },
};

type Stats = { opened: number; closed: number; updated: number };
let running: Promise<Stats> | null = null;

async function rebalance({ strategy, params }: { strategy: { id: string; displayName: string }; params: Params }): Promise<Stats> {
  const stats = { opened: 0, closed: 0, updated: 0 };
  const now = Date.now();
  const hours = new Set(params.rebalanceHoursUtc);
  // última hora de troca já passada
  let grid = Math.floor(now / HOUR) * HOUR;
  while (!hours.has(new Date(grid).getUTCHours())) grid -= HOUR;
  if (now - grid > MAX_DELAY_MS) return stats;

  const all = await prisma.signal.findMany({ where: { strategyId: strategy.id } });
  const open = all.filter((s) => s.status === 'OPEN');
  if (open.some((s) => (parse(s.extraInfo).lastRebalance ?? 0) >= grid)) return { ...stats, updated: open.length };
  if (!open.length && all.some((s) => (parse(s.extraInfo).lastRebalance ?? 0) >= grid)) return stats;

  // a lista deste instante (o cron cria-a depois das estratégias; aqui garante-se antes)
  await ensure4hBtcSnapshots().catch((e) => console.error(`[${topBtc30.name}] listas de 4h:`, e instanceof Error ? e.message : e));
  const snap = await prisma.btcPairsSnapshot.findUnique({ where: { takenAt: new Date(grid) } });
  if (!snap) {
    console.error(`[${topBtc30.name}] sem lista de ${new Date(grid).toISOString()}; troca adiada`);
    return stats;
  }
  const exclude = new Set(params.excludeSymbols ?? []);
  const pairs: BtcPair[] = JSON.parse(snap.data);
  const ranked = pairs
    .filter((p) => p.symbol !== 'BTCUSDT' && !exclude.has(p.symbol) && p.turnover24h >= params.minTurnover24h)
    .filter((p) => p.chg30d != null && Number.isFinite(p.chg30d))
    .sort((a, b) => (b.chg30d as number) - (a.chg30d as number))
    .slice(0, params.topN);
  if (ranked.length < params.topN) {
    console.error(`[${topBtc30.name}] lista com só ${ranked.length} moedas elegíveis; troca adiada`);
    return stats;
  }
  const rank = new Map(ranked.map((p, i) => [p.symbol, { pos: i + 1, chg30d: p.chg30d as number }]));
  const prices = await lastPrices();
  const priceOf = (sym: string) => {
    const p = prices.get(sym);
    return p && Number.isFinite(p) && p > 0 ? p : null;
  };

  let cash = cashOf(all);

  const stamp = (i: Info) => ({ ...i, lastRebalance: grid });
  const at = new Date();

  // 1) vende as que saíram do top
  const kept: Array<{ sig: (typeof open)[number]; info: Info; price: number }> = [];
  for (const sig of open) {
    const info = parse(sig.extraInfo);
    const price = priceOf(sig.symbol);
    if (rank.has(sig.symbol) || !price) {
      if (!price) console.error(`[${topBtc30.name}] sem preço de ${sig.symbol}; fica na carteira`);
      kept.push({ sig, info, price: price ?? sig.entryPrice });
      continue;
    }
    const left = info.left ?? 1;
    const realized = (info.fills ?? []).reduce((a, f) => a + f.frac * (f.price / sig.entryPrice - 1), 0);
    const resultPct = (realized + left * (price / sig.entryPrice - 1)) * 100;
    cash += (info.weightPct ?? 0) * left * (price / sig.entryPrice);
    await prisma.signal.update({
      where: { id: sig.id },
      data: {
        status: 'CLOSED',
        exitPrice: price,
        exitAt: at,
        resultPct,
        exitReason: 'Saiu do top 20 (variação 30d contra o BTC)',
        lastCheckedAt: at,
        extraInfo: JSON.stringify(stamp(info)),
      },
    });
    stats.closed++;
  }

  // 2) limite de peso: vende o excesso acima de capWeight do valor da carteira
  const value = (k: (typeof kept)[number]) => (k.info.weightPct ?? 0) * (k.info.left ?? 1) * (k.price / k.sig.entryPrice);
  const nav = cash + kept.reduce((a, k) => a + value(k), 0);
  for (const k of kept) {
    const v = value(k);
    const r = rank.get(k.sig.symbol);
    const info: Info = { ...k.info, rank: r?.pos ?? k.info.rank, chg30d: r?.chg30d ?? k.info.chg30d, navPct: nav };
    if (v > params.capWeight * nav && (k.info.weightPct ?? 0) > 0) {
      const excess = v - params.capWeight * nav;
      const frac = excess / ((k.info.weightPct as number) * (k.price / k.sig.entryPrice));
      info.fills = [...(k.info.fills ?? []), { frac, price: k.price, at: at.getTime() }];
      info.left = (k.info.left ?? 1) - frac;
      cash += excess;
      console.log(`[${topBtc30.name}] ${k.sig.symbol}: ${((v / nav) * 100).toFixed(1)}% da carteira, vende o excesso acima de ${params.capWeight * 100}%`);
    }
    k.info = info;
    await prisma.signal.update({
      where: { id: k.sig.id },
      data: { lastCheckedAt: at, strength: Math.max(60, 100 - (r?.pos ?? 20) * 2), extraInfo: JSON.stringify(stamp(info)) },
    });
    stats.updated++;
  }

  // 3) compra as que entraram, com o dinheiro em caixa dividido por elas
  const held = new Set(kept.map((k) => k.sig.symbol));
  const slots = Math.max(0, params.topN - held.size);
  const entrants = ranked.filter((p) => !held.has(p.symbol) && priceOf(p.symbol)).slice(0, slots);
  if (cash < -1e-6) console.error(`[${topBtc30.name}] caixa negativa (${cash.toFixed(2)}): há compras a mais na BD`);
  if (entrants.length && cash > 1e-9) {
    const each = cash / entrants.length;
    for (const p of entrants) {
      const price = priceOf(p.symbol)!;
      const r = rank.get(p.symbol)!;
      await prisma.signal.create({
        data: {
          symbol: p.symbol,
          direction: 'BUY',
          timeframe: '4h',
          strategyId: strategy.id,
          strategyName: strategy.displayName,
          entryPrice: price,
          strength: Math.max(60, 100 - r.pos * 2),
          status: 'OPEN',
          barTime: new Date(grid),
          extraInfo: JSON.stringify({
            source: 'bybit',
            papel: true,
            rank: r.pos,
            chg30d: r.chg30d,
            ratio: p.ratio,
            turnover24h: p.turnover24h,
            weightPct: each,
            navPct: nav,
            lastRebalance: grid,
            snapshot: snap.takenAt.toISOString(),
          }),
        },
      });
      stats.opened++;
    }
    cash = 0;
  }
  console.log(
    `[${topBtc30.name}] troca de ${new Date(grid).toISOString().slice(0, 16)}: ${stats.closed} saíram, ${stats.opened} entraram, ` +
      `carteira ${nav.toFixed(2)} (início ${CAPITAL}), caixa ${cash.toFixed(2)}`
  );
  return stats;
}
