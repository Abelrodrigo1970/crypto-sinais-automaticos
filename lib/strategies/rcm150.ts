import { prisma } from '../db';
import { fetchCandles, fetchCurrentPrice, type Candle } from '../marketData';
import { fetchAllPerps, mapLimit } from './scanner10';
import { rma } from './rma';
import { BARS, DAY, selectEntries } from './rcm150Calc';
import { sma } from './series';
import type { PortfolioStrategyDefinition } from './types';

type Params = {
  /** Moedas no universo da semana (as mais fortes contra o BTC) */
  universeTop: number;
  /** Dias da força contra o BTC que escolhe o universo (à segunda-feira 00h UTC) */
  universeDays: number;
  /** Só entra se a moeda estiver positiva contra o BTC nestes dias (0 = sem filtro) */
  filterDays: number;
  /** Só entra com o fecho diário do BTC acima da SMA desta janela (0 = sem filtro) */
  btcSma: number;
  /** Trailing stop: máximo desde a entrada − atrStop × ATR(atrPeriod), verificado no fecho */
  atrStop: number;
  atrPeriod: number;
  /** Fecha ao fim destes dias se o trailing ainda não saiu */
  maxDays: number;
  /** USDT simulados por trade (só papel) */
  usdPerTrade: number;
  maxPositions: number;
  excludeSymbols: string[];
};

const CONCURRENCY = 8;
/** Só entra se a vela diária de sinal fechou há menos disto */
const ENTRY_MAX_DELAY_MS = 22 * 60 * 60_000;
const SKIP = new Set(['BTCUSDT', 'ETHBTCUSDT', 'USDCUSDT', 'USDEUSDT', 'USD1USDT', 'PAXGUSDT', 'XAUTUSDT']);

/** Última vela diária já tratada nas entradas (evita recarregar todas as moedas em cada corrida) */
let doneBar = 0;

/**
 * RCM150 (backtest 31/12/2026, 449 perpétuos, jan/2025–dez/2026, 100 USD por trade, comissão 0,1% por lado):
 * universo semanal = as 150 moedas mais fortes contra o BTC nos 7 dias até segunda 00h UTC; entra com o sinal
 * da Rel. Momentum Accel (impulso EMA7/KAMA30 acima da banda 7d + 1σ) no fecho diário, só com a moeda positiva
 * contra o BTC em 14 dias e o BTC acima da SMA50; sai no fecho abaixo do trailing máximo − 3×ATR(7).
 * Backtest: 2953 trades, +9781 USD, fator de lucro 1,36 (2025 +3003, 2026 +6778). Só em papel.
 */
export const rcm150: PortfolioStrategyDefinition<Params> = {
  kind: 'portfolio',
  paperOnly: true,
  createActive: true,
  name: 'RCM150',
  displayName: 'RCM150 (top 150 vs BTC, papel)',
  description:
    'Só em papel, 100 USDT por trade. Universo: todas as segundas-feiras às 00h UTC, as 150 moedas (perpétuos USDT da Bybit) ' +
    'que mais subiram contra o BTC nos 7 dias anteriores. Compra no fecho diário quando o impulso (EMA7 − KAMA30) / KAMA30 fica ' +
    'acima da sua média de 7 dias + 1 desvio-padrão, a moeda está positiva contra o BTC em 14 dias e o BTC fecha acima da SMA50. ' +
    'Vende no fecho abaixo do trailing stop (máximo desde a entrada − 3×ATR(7)) ou aos 120 dias. ' +
    'Backtest 2025–2026: 2953 trades, fator de lucro 1,36, +9781 USD com 100 por trade.',
  timeframe: '1d',
  defaultParams: {
    universeTop: 150,
    universeDays: 7,
    filterDays: 14,
    btcSma: 50,
    atrStop: 3,
    atrPeriod: 7,
    maxDays: 120,
    usdPerTrade: 100,
    maxPositions: 150,
    excludeSymbols: [],
  },

  async run({ strategy, params }) {
    const stats = { opened: 0, closed: 0, updated: 0 };
    const rp = { ...rma.defaultParams, atrStop: params.atrStop, atrPeriod: params.atrPeriod, regimeSma: 0 };

    // 1) Saídas: trailing nas velas diárias fechadas de cada posição aberta
    const open = await prisma.signal.findMany({ where: { strategyId: strategy.id, status: 'OPEN' } });
    for (const sig of open) {
      try {
        if (!sig.barTime) continue;
        const entryBar = sig.barTime.getTime();
        const candles = await fetchCandles(sig.symbol, '1d', BARS);
        const last = candles[candles.length - 1];
        if (!last || last.timestamp <= entryBar) {
          stats.updated++;
          continue;
        }
        const d = rma.manage(
          { symbol: sig.symbol, asset: undefined as never, candles, params: rp },
          { direction: 'BUY', entryBarTime: entryBar, entryRefPrice: sig.entryPrice }
        );
        const tooOld = last.timestamp - entryBar >= params.maxDays * DAY;
        if (!d.exit && !tooOld) {
          if (d.stopLoss != null && d.stopLoss !== sig.stopLoss) {
            await prisma.signal.update({ where: { id: sig.id }, data: { stopLoss: d.stopLoss, lastCheckedAt: new Date() } });
          }
          stats.updated++;
          continue;
        }
        const price = await fetchCurrentPrice(sig.symbol);
        await prisma.signal.update({
          where: { id: sig.id },
          data: {
            status: 'CLOSED',
            exitPrice: price,
            exitAt: new Date(),
            resultPct: ((price - sig.entryPrice) / sig.entryPrice) * 100,
            exitReason: d.exit ? d.reason ?? 'trailing stop' : `${params.maxDays} dias sem sair pelo trailing`,
            lastCheckedAt: new Date(),
          },
        });
        stats.closed++;
      } catch (error) {
        console.error(`[${rcm150.name}] erro a gerir ${sig.symbol}:`, error instanceof Error ? error.message : error);
      }
    }

    // 2) Entradas: uma vez por vela diária, logo a seguir ao fecho
    const btcC = await fetchCandles('BTCUSDT', '1d', BARS);
    const lastBar = btcC[btcC.length - 1]?.timestamp;
    if (!lastBar || lastBar === doneBar || Date.now() - (lastBar + DAY) > ENTRY_MAX_DELAY_MS) return stats;

    if (params.btcSma > 0) {
      const s = sma(btcC.map((c) => c.close), params.btcSma);
      if (!(btcC[btcC.length - 1].close > s[s.length - 1])) {
        console.log(`[${rcm150.name}] BTC abaixo da SMA${params.btcSma}: sem entradas`);
        doneBar = lastBar;
        return stats;
      }
    }

    const exclude = new Set(params.excludeSymbols ?? []);
    const perps = (await fetchAllPerps()).filter((p) => !SKIP.has(p.symbol) && !exclude.has(p.symbol));
    const loaded = await mapLimit(perps, CONCURRENCY, (p) =>
      fetchCandles(p.symbol, '1d', BARS)
        .then((c) => [p, c] as const)
        .catch(() => [p, null] as const)
    );

    const { universe, entries, weekBar } = selectEntries(btcC, loaded.filter((x): x is readonly [(typeof perps)[number], Candle[]] => !!x[1]), lastBar, params);
    const stillOpen = await prisma.signal.findMany({ where: { strategyId: strategy.id, status: 'OPEN' }, select: { symbol: true } });
    const busy = new Set(stillOpen.map((s) => s.symbol));
    let openCount = stillOpen.length;
    const barTime = new Date(lastBar);
    let signals = 0;

    for (const { p, c, rsU, rsF, sig } of entries) {
      if (openCount >= params.maxPositions) break;
      if (busy.has(p.symbol)) continue;
      signals++;
      const already = await prisma.signal.findFirst({ where: { strategyId: strategy.id, symbol: p.symbol, barTime }, select: { id: true } });
      if (already) continue;
      const price = p.lastPrice;
      if (!price || !Number.isFinite(price)) continue;
      await prisma.signal.create({
        data: {
          symbol: p.symbol,
          direction: 'BUY',
          timeframe: '1d',
          strategyId: strategy.id,
          strategyName: strategy.displayName,
          entryPrice: price,
          stopLoss: sig.stopLoss ?? null,
          strength: sig.strength,
          status: 'OPEN',
          barTime,
          extraInfo: JSON.stringify({
            source: 'bybit',
            paper: true,
            usdPerTrade: params.usdPerTrade,
            vsBtcUniverso: rsU,
            vsBtcFiltro: rsF,
            refPrice: c[c.length - 1].close,
            ...sig.info,
          }),
        },
      });
      stats.opened++;
      openCount++;
    }
    console.log(
      `[${rcm150.name}] vela ${barTime.toISOString().slice(0, 10)}: universo ${universe.length} (semana de ${new Date(weekBar + DAY).toISOString().slice(0, 10)}), ${signals} sinais, ${stats.opened} entradas`
    );
    doneBar = lastBar;
    return stats;
  },
};
