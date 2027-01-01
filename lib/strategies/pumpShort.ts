import { prisma } from '../db';
import { fetchCandles } from '../marketData';
import { mapLimit } from './scanner10';
import { detectAlerts, findFill, manageShort, H, M5, type PumpShortParams } from './pumpShortCalc';
import type { PortfolioStrategyDefinition } from './types';

type Params = PumpShortParams & { usdPerTrade: number; maxPositions: number; excludeSymbols: string[] };

const BYBIT = 'https://api.bybit.com';
const CONCURRENCY = 4;
/** Procura alertas nas últimas horas (a janela de espera pela entrada + margem para corridas falhadas) */
const LOOKBACK_H = 26;
const STABLE = new Set(['USDC', 'USDE', 'FDUSD', 'DAI', 'TUSD', 'USDD', 'PYUSD', 'USD1', 'RLUSD', 'BUSD', 'USTC', 'XAUT', 'PAXG']);

/** Evita duas corridas em simultâneo no mesmo processo (o motor às vezes é chamado duas vezes) */
let running = false;

async function getJson(url: string): Promise<any> {
  for (let i = 0; i < 3; i++) {
    try {
      const r = await fetch(url, { cache: 'no-store' });
      if (r.ok) return await r.json();
    } catch {
      /* tenta de novo */
    }
    await new Promise((res) => setTimeout(res, 800 * (i + 1)));
  }
  throw new Error(`sem resposta: ${url}`);
}

/**
 * pump_short5% (backtest 01/01/2027 sobre os 103 alertas do pump-alert de 26/12 a 01/01: 72 trades, +332 USD com
 * 100 por trade, fator de lucro 2,20 — só uma semana de dados). Só em papel.
 */
export const pumpShort: PortfolioStrategyDefinition<Params> = {
  kind: 'portfolio',
  paperOnly: true,
  createActive: true,
  name: 'PUMP_SHORT5',
  displayName: 'pump_short5% (papel)',
  description:
    'Só em papel, 100 USDT por trade. Quando sai um alerta do pump-alert (subida ≥ 8% numa hora com volume ≥ 4× o normal, ' +
    'moeda calma antes, volume 24h ≥ 1 M$), espera até 24h que o preço suba mais 5% e entra em SHORT nesse preço. ' +
    'Stop 10% acima da entrada; fecha metade com 18% de lucro e o resto com 25% ou ao fim de 48h. ' +
    'Backtest (só 1 semana, 26/12–01/01): 72 trades, fator de lucro 2,20.',
  timeframe: '5m',
  defaultParams: {
    pumpPct: 8,
    volMult: 4,
    calmPct: 10,
    minTurnover24h: 1_000_000,
    min24hPct: 4,
    triggerPct: 5,
    waitHours: 24,
    slPct: 10,
    tp1Pct: 18,
    tp1Frac: 0.5,
    tp2Pct: 25,
    maxHours: 48,
    usdPerTrade: 100,
    maxPositions: 50,
    excludeSymbols: [],
  },

  async run({ strategy, params }) {
    const stats = { opened: 0, closed: 0, updated: 0 };
    if (running) return stats;
    running = true;
    try {
      const now = Date.now();

      // 1) Gestão das posições abertas: reproduz o trade nas velas de 5m desde a entrada
      const open = await prisma.signal.findMany({ where: { strategyId: strategy.id, status: 'OPEN' } });
      for (const sig of open) {
        try {
          const info = JSON.parse(sig.extraInfo || '{}');
          const fill = { time: Number(info.fillTime), price: sig.entryPrice };
          if (!fill.time) continue;
          const c5 = await fetchCandles(sig.symbol, '5m', Math.min(1000, Math.ceil((now - fill.time) / M5) + 3));
          const st = manageShort(c5, fill, params, now);
          if (st.closed) {
            await prisma.signal.update({
              where: { id: sig.id },
              data: {
                status: 'CLOSED',
                exitPrice: st.exitPrice,
                exitAt: new Date(st.exitAt!),
                resultPct: st.resultPct,
                exitReason: st.reason,
                lastCheckedAt: new Date(),
                extraInfo: JSON.stringify({ ...info, tp1Hit: st.tp1Hit, tp1At: st.tp1At ?? null }),
              },
            });
            stats.closed++;
          } else {
            if (st.tp1Hit && !info.tp1Hit) {
              await prisma.signal.update({
                where: { id: sig.id },
                data: { lastCheckedAt: new Date(), extraInfo: JSON.stringify({ ...info, tp1Hit: true, tp1At: st.tp1At ?? null }) },
              });
            }
            stats.updated++;
          }
        } catch (error) {
          console.error(`[${pumpShort.name}] erro a gerir ${sig.symbol}:`, error instanceof Error ? error.message : error);
        }
      }

      // 2) Novos alertas nas últimas 26h e entrada quando o preço sobe mais 5%
      const inst: any[] = [];
      let cursor = '';
      do {
        const j = await getJson(`${BYBIT}/v5/market/instruments-info?category=linear&limit=1000${cursor ? `&cursor=${encodeURIComponent(cursor)}` : ''}`);
        inst.push(...(j.result?.list ?? []));
        cursor = j.result?.nextPageCursor ?? '';
      } while (cursor);
      const ok = new Set(
        inst
          .filter((i) => i.status === 'Trading' && i.quoteCoin === 'USDT' && i.contractType === 'LinearPerpetual' && String(i.symbol).endsWith('USDT'))
          .filter((i) => !['stock', 'xstocks', 'ETF', 'commodity', 'forex'].includes(i.symbolType) && !STABLE.has(String(i.baseCoin).toUpperCase()))
          .map((i) => i.symbol)
      );
      const exclude = new Set(params.excludeSymbols ?? []);
      const tick = await getJson(`${BYBIT}/v5/market/tickers?category=linear`);
      // pré-filtro: só moedas líquidas que andaram pelo menos pumpPct % nas últimas 24h (máximo ÷ mínimo)
      const cand = (tick.result?.list ?? []).filter(
        (t: any) =>
          ok.has(t.symbol) &&
          !exclude.has(t.symbol) &&
          parseFloat(t.turnover24h) >= params.minTurnover24h &&
          parseFloat(t.highPrice24h) / parseFloat(t.lowPrice24h) - 1 >= params.pumpPct / 100
      );

      const stillOpen = await prisma.signal.findMany({ where: { strategyId: strategy.id, status: 'OPEN' }, select: { symbol: true } });
      const busy = new Set(stillOpen.map((s: { symbol: string }) => s.symbol));
      let openCount = stillOpen.length;
      const fromTs = now - LOOKBACK_H * H;
      let alerts = 0;

      await mapLimit(cand, CONCURRENCY, async (t: any) => {
        const symbol: string = t.symbol;
        try {
          const c5 = await fetchCandles(symbol, '5m', (LOOKBACK_H + 25) * 12);
          const h1 = await fetchCandles(symbol, '1h', 240, { includeOpenCandle: true });
          const found = detectAlerts(c5, h1, fromTs, params);
          alerts += found.length;
          for (const a of found) {
            if (busy.has(symbol) || openCount >= params.maxPositions) break;
            const barTime = new Date(a.barTime);
            const already = await prisma.signal.findFirst({ where: { strategyId: strategy.id, symbol, barTime }, select: { id: true } });
            if (already) continue;
            const fill = findFill(c5, a, params);
            if (!fill) continue; // ainda à espera dos +5% (ou já passaram as 24h)
            const st = manageShort(c5, fill, params, now);
            const SL = fill.price * (1 + params.slPct / 100);
            await prisma.signal.create({
              data: {
                symbol,
                direction: 'SELL',
                timeframe: '5m',
                strategyId: strategy.id,
                strategyName: strategy.displayName,
                entryPrice: fill.price,
                stopLoss: SL,
                target1: fill.price * (1 - params.tp1Pct / 100),
                target2: fill.price * (1 - params.tp2Pct / 100),
                strength: Math.min(100, Math.round(a.volX * 10)),
                status: st.closed ? 'CLOSED' : 'OPEN',
                generatedAt: new Date(fill.time + M5),
                barTime,
                lastCheckedAt: new Date(),
                ...(st.closed ? { exitPrice: st.exitPrice, exitAt: new Date(st.exitAt!), resultPct: st.resultPct, exitReason: st.reason } : {}),
                extraInfo: JSON.stringify({
                  source: 'bybit',
                  paper: true,
                  usdPerTrade: params.usdPerTrade,
                  alertTime: a.barTime + M5,
                  alertPrice: a.price,
                  rise1h: a.rise1h,
                  volX: a.volX,
                  pre24: a.pre24,
                  fillTime: fill.time,
                  tp1Hit: st.tp1Hit,
                  tp1At: st.tp1At ?? null,
                }),
              },
            });
            stats.opened++;
            if (st.closed) stats.closed++;
            else {
              busy.add(symbol);
              openCount++;
            }
          }
        } catch (error) {
          console.error(`[${pumpShort.name}] erro em ${symbol}:`, error instanceof Error ? error.message : error);
        }
      });
      console.log(`[${pumpShort.name}] ${cand.length} candidatas · ${alerts} alertas nas últimas ${LOOKBACK_H}h · ${stats.opened} entradas · ${open.length} abertas antes`);
      return stats;
    } finally {
      running = false;
    }
  },
};
