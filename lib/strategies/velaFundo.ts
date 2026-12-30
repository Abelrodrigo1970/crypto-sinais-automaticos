import { prisma } from '../db';
import { fetchCandles, fetchCurrentPrice } from '../marketData';
import { EXIT_RETRY_STATUSES, canClose, canOpen, closePosition, openPosition, settleExchangeTpsl } from '../bybitTrading';
import { fetchAllPerps, mapLimit } from './scanner10';
import { entryAt, findExit, pnlUsd, type Bar } from './velaFundoCalc';
import type { PortfolioStrategyDefinition } from './types';

type Params = {
  /** C1 = mínimo abaixo dos mínimos das N velas anteriores */
  lookN: number;
  /** Stop: mínimo de C1 − slMult × tamanho de C1 */
  slMult: number;
  /** Alvo: entrada + tpMult × tamanho de C1 */
  tpMult: number;
  /** Stop máximo em % da entrada (0 = sem limite, como no backtest da lista) */
  slMax: number;
  /** Valor simulado por trade (USDT) */
  usdPerTrade: number;
  /** Taxa por lado (%) usada no resultado em USD simulado */
  feePct: number;
  /** Velas para trás em que ainda se aceita uma entrada (cobre corridas do cron falhadas) */
  lookbackBars: number;
  maxPositions: number;
  /** Lista de moedas (perpétuos Bybit). Os que na Bybit têm prefixo 1000… são encontrados sozinhos. */
  includeSymbols: string[];
  listVersion: string;
  excludeSymbols: string[];
  /** Só aceita C1 se o mínimo estiver ≥ dropPct% abaixo do máximo das dropHours velas anteriores (0 = sem filtro) */
  dropPct: number;
  dropHours: number;
  /** true = só em papel (nunca envia ordens novas para a Bybit, mesmo com Bybit ON) */
  paperOnly: boolean;
  /** Parâmetros repostos a partir do código quando a listVersion muda */
  syncKeys: string[];
};

const HOUR = 3_600_000;

/**
 * Lista vf_1h_top70 (30/12/2026, pedido do utilizador): as 70 moedas com mais lucro no backtest de todos os
 * perpétuos USDT de cripto da Bybit (499, jan/2025–dez/2026, velas de 1h, execução como a app) com a regra
 * queda ≥15% em 24h + stop 3× C1 + alvo 6× C1, 100 USD/trade, taxa 0,1%/lado.
 * Nas 70: 2 089 trades, +14 051 USD, PF 1,71 (escolhidas com os mesmos dados: resultado inflacionado).
 * Nas 489 moedas com trades a mesma regra perdeu (−11 147, PF 0,89). Teste honesto (top 70 de 2025 testado em 2026):
 * +1 040 USD, PF 1,10. Por isso fica só em papel até haver resultados com dados novos.
 */
export const VF_1H_LIST = [
  'BTWUSDT', 'SIRENUSDT', 'VELVETUSDT', 'QUSDT', 'BEATUSDT', 'PIEVERSEUSDT', 'ARIAUSDT', 'TAUSDT',
  'HUSDT', 'BSBUSDT', 'AKEUSDT', 'JELLYJELLYUSDT', 'LIGHTUSDT', 'BLESSUSDT', '1000TAGUSDT', 'ZECUSDT',
  'BUSDT', 'EVAAUSDT', 'MAGMAUSDT', 'BLUAIUSDT', 'ZBCNUSDT', 'BANUSDT', 'VVVUSDT', 'BRUSDT',
  'BANKUSDT', 'NAORISUSDT', 'UBUSDT', 'TACUSDT', 'XNYUSDT', 'EDENUSDT', 'AIOUSDT', 'APRUSDT',
  'DOLOUSDT', 'CAPUSDT', 'LABUSDT', 'UAIUSDT', 'HANAUSDT', 'DBRUSDT', 'OKBUSDT', 'RIVERUSDT',
  'ESPORTSUSDT', 'TRBUSDT', 'ELSAUSDT', 'TRIAUSDT', '1000RATSUSDT', 'CRVUSDT', 'STOUSDT', 'TWTUSDT',
  'FHEUSDT', 'ORCAUSDT', 'ZORAUSDT', 'MERLUSDT', '1000NEIROCTOUSDT', 'ROBOUSDT', 'VIRTUALUSDT', 'BANANAS31USDT',
  'BILLUSDT', 'REZUSDT', '1000TOSHIUSDT', 'PHAROSUSDT', 'BELUSDT', 'MUSDT', 'INITUSDT', 'ONGUSDT',
  'WETUSDT', 'GRIFFAINUSDT', 'KERNELUSDT', 'SIGNUSDT', 'JCTUSDT', 'B2USDT',
];
/** Nome antigo mantido por compatibilidade */
export const VF_1H_TOP50 = VF_1H_LIST;

/** Encontra o perpétuo Bybit de cada entrada da lista (aceita XUSDT ou 1000XUSDT, etc.) */
function resolveSymbols(list: string[], perps: Set<string>): { symbols: string[]; missing: string[] } {
  const symbols: string[] = [];
  const missing: string[] = [];
  for (const raw of list) {
    const s = raw.toUpperCase();
    const base = s.endsWith('USDT') ? s.slice(0, -4) : s;
    const hit = [s, `${base}USDT`, `1000${base}USDT`, `10000${base}USDT`, `1000000${base}USDT`].find((c) => perps.has(c));
    if (hit) symbols.push(hit);
    else missing.push(raw);
  }
  return { symbols: Array.from(new Set(symbols)), missing };
}

function parseInfo(extraInfo: string | null): Record<string, any> {
  try {
    const v = JSON.parse(extraInfo || '{}');
    return v && typeof v === 'object' ? v : {};
  } catch {
    return {};
  }
}

function indexOf(bars: Bar[], time: number): number {
  for (let i = bars.length - 1; i >= 0; i--) {
    if (bars[i].timestamp === time) return i;
    if (bars[i].timestamp < time) return -1;
  }
  return -1;
}

/**
 * vela_de_fundo 1h, só em papel. O backtest usa uma ordem stop no máximo de C1 e stop/alvo tocados dentro
 * da vela; aqui o motor (que corre de hora a hora) reproduz isso com as velas de 1h fechadas: a entrada e a
 * saída ficam aos preços que o backtest usaria.
 *
 * Bybit (29/12/2026, pedido do utilizador; com tradingOn e as chaves ligadas): só entra quando a vela de entrada é
 * a última vela fechada (sinal da última hora), o preço atual ainda está acima do stop e no máximo 1× o tamanho de
 * C1 acima da entrada, e não há outra posição executada nessa moeda. Compra a mercado (IOC) com o stop e o alvo do
 * sinal colocados na Bybit na própria ordem (disparam a qualquer hora). Quando a regra em papel sai, confirma pelo
 * tamanho da posição: já fechada → CLOSED ao preço da regra; ainda aberta → fecha a mercado.
 */
export const velaFundo: PortfolioStrategyDefinition<Params> = {
  kind: 'portfolio',
  name: 'VELA_DE_FUNDO_1H',
  displayName: 'vela_de_fundo 1h (top 70, papel)',
  description:
    'Long em velas de 1h nas 70 moedas da lista vf_1h_top70. C1 = vela com mínimo abaixo dos mínimos das 10 anteriores ' +
    'e pelo menos 15% abaixo do máximo das 24h anteriores. Compra se a vela seguinte passar o máximo de C1 (ordem stop, só nessa vela), ' +
    'ao preço max(abertura, máximo de C1). Stop no mínimo de C1 − 3× o tamanho de C1; alvo na entrada + 6× o tamanho de C1. ' +
    'Uma posição por moeda. Só em papel (paperOnly): não envia ordens novas para a Bybit.',
  timeframe: '1h',
  defaultParams: {
    lookN: 10,
    slMult: 3,
    tpMult: 6,
    slMax: 0,
    usdPerTrade: 100,
    feePct: 0.1,
    lookbackBars: 3,
    maxPositions: 70,
    includeSymbols: VF_1H_LIST,
    listVersion: 'vf_1h_top70-q15-sl3-tp6-2026-12-30',
    excludeSymbols: [],
    dropPct: 15,
    dropHours: 24,
    paperOnly: true,
    syncKeys: ['slMult', 'tpMult', 'slMax', 'maxPositions', 'dropPct', 'dropHours', 'paperOnly'],
  },

  async run({ strategy, params }) {
    const stats = { opened: 0, closed: 0, updated: 0 };
    // paperOnly: nunca abre ordens novas na Bybit (as posições reais já abertas continuam a ser fechadas)
    const tradeEntries = params.paperOnly === true ? false : await canOpen(strategy.tradingOn);

    // saídas reais que ficaram por fazer
    if (canClose()) {
      const retries = await prisma.signal.findMany({
        where: { strategyId: strategy.id, status: 'CLOSED', execStatus: { in: EXIT_RETRY_STATUSES } },
      });
      for (const sig of retries) {
        try {
          await closePosition(sig, await fetchCurrentPrice(sig.symbol));
        } catch (error) {
          console.error(`[${velaFundo.name}] saída ${sig.symbol}:`, error instanceof Error ? error.message : error);
        }
      }
    }
    const p = { lookN: params.lookN, slMult: params.slMult, tpMult: params.tpMult, slMax: params.slMax, dropPct: params.dropPct ?? 0, dropHours: params.dropHours ?? 24 };
    const usd = params.usdPerTrade;

    const perps = await fetchAllPerps();
    const { symbols, missing } = resolveSymbols(
      (params.includeSymbols?.length ? params.includeSymbols : VF_1H_LIST).filter((s) => !(params.excludeSymbols ?? []).includes(s)),
      new Set(perps.map((x) => x.symbol))
    );
    if (missing.length) console.log(`[${velaFundo.name}] sem perpétuo na Bybit: ${missing.join(', ')}`);

    const open = await prisma.signal.findMany({ where: { strategyId: strategy.id, status: 'OPEN' } });
    const openBySymbol = new Map(open.map((s) => [s.symbol, s]));
    let openCount = open.length;
    const now = Date.now();
    // vela de 1h mais recente que já fechou
    const lastClosedBar = Math.floor(now / HOUR) * HOUR - HOUR;

    // posições abertas de moedas que saíram da lista também são geridas
    const all = Array.from(new Set([...symbols, ...open.map((s) => s.symbol)]));

    await mapLimit(all, 4, async (symbol) => {
      try {
        const pos = openBySymbol.get(symbol);
        const entryBarTime = pos?.barTime?.getTime();
        const hoursBack = entryBarTime ? Math.ceil((now - entryBarTime) / HOUR) : 0;
        const limit = Math.max(p.lookN + params.lookbackBars + 5, hoursBack + 5);
        const candles = await fetchCandles(symbol, '1h', Math.min(limit, 5000));
        const bars: Bar[] = candles.map((c) => ({ timestamp: c.timestamp, open: c.open, high: c.high, low: c.low, close: c.close }));
        if (bars.length < p.lookN + 2) return;
        if (bars[bars.length - 1].timestamp < lastClosedBar - HOUR) return; // dados atrasados

        // índice a partir do qual a moeda está livre para nova entrada
        let freeAfter = -1;

        // 1) gerir a posição aberta
        if (pos && entryBarTime != null) {
          const k = indexOf(bars, entryBarTime);
          if (k < 0) {
            console.error(`[${velaFundo.name}] ${symbol}: vela de entrada fora das velas carregadas`);
            return;
          }
          const ex = findExit(bars, k, pos.stopLoss!, pos.target1!);
          if (!ex) {
            await prisma.signal.update({ where: { id: pos.id }, data: { lastCheckedAt: new Date() } });
            stats.updated++;
            return; // ainda aberta: sem novas entradas nesta moeda
          }
          const info = parseInfo(pos.extraInfo);
          await prisma.signal.update({
            where: { id: pos.id },
            data: {
              status: 'CLOSED',
              exitPrice: ex.price,
              exitAt: new Date(Math.min(bars[ex.index].timestamp + HOUR, now)),
              resultPct: ((ex.price - pos.entryPrice) / pos.entryPrice) * 100,
              exitReason: ex.reason === 'stop' ? `Stop (${p.slMult}× C1 abaixo do mínimo de C1)` : `Alvo (${p.tpMult}× C1)`,
              lastCheckedAt: new Date(),
              extraInfo: JSON.stringify({ ...info, pnlUsd: +pnlUsd(pos.entryPrice, ex.price, usd, params.feePct).toFixed(2), exitBar: bars[ex.index].timestamp }),
            },
          });
          stats.closed++;
          openCount--;
          freeAfter = ex.index;
          if (canClose() && pos.execStatus && ['FILLED', 'PARTIAL'].includes(pos.execStatus)) {
            const closedSig = await prisma.signal.findUnique({ where: { id: pos.id } });
            if (closedSig) await settleExchangeTpsl(closedSig, ex.price, await fetchCurrentPrice(symbol));
          }
        } else {
          // última saída desta moeda (para não sobrepor posições, como no backtest)
          const last = await prisma.signal.findFirst({
            where: { strategyId: strategy.id, symbol, status: 'CLOSED' },
            orderBy: { exitAt: 'desc' },
            select: { extraInfo: true },
          });
          const exitBar = parseInfo(last?.extraInfo ?? null).exitBar;
          if (typeof exitBar === 'number') freeAfter = indexOf(bars, exitBar);
          if (typeof exitBar === 'number' && freeAfter < 0 && exitBar >= bars[0].timestamp) freeAfter = bars.length;
        }

        // 2) entradas: C1 cuja vela de entrada é uma das últimas `lookbackBars` velas fechadas
        const firstEntry = Math.max(bars.length - params.lookbackBars, freeAfter + 1);
        for (let k = firstEntry; k < bars.length; k++) {
          if (openCount >= params.maxPositions) return;
          const e = entryAt(bars, k - 1, p);
          if (!e) continue;
          const barTime = new Date(bars[k].timestamp);
          const already = await prisma.signal.findFirst({ where: { strategyId: strategy.id, symbol, barTime }, select: { id: true } });
          if (already) return;
          const ex = findExit(bars, k, e.stop, e.target);
          const rngPct = ((e.c1High - e.c1Low) / e.entry) * 100;
          const info = {
            source: 'bybit',
            papel: !tradeEntries,
            exchangeTpsl: tradeEntries,
            usdSimulado: usd,
            sizePct: 1,
            c1Bar: bars[k - 1].timestamp,
            c1Low: e.c1Low,
            c1High: e.c1High,
            c1Pct: +rngPct.toFixed(2),
            stopPct: +(((e.entry - e.stop) / e.entry) * 100).toFixed(2),
            refPrice: e.entry,
            barTime: bars[k].timestamp,
            ...(ex ? { pnlUsd: +pnlUsd(e.entry, ex.price, usd, params.feePct).toFixed(2), exitBar: bars[ex.index].timestamp } : {}),
          };
          const created = await prisma.signal.create({
            data: {
              symbol,
              direction: 'BUY',
              timeframe: '1h',
              strategyId: strategy.id,
              strategyName: strategy.displayName,
              entryPrice: e.entry,
              stopLoss: e.stop,
              target1: e.target,
              strength: 70,
              status: ex ? 'CLOSED' : 'OPEN',
              generatedAt: barTime,
              barTime,
              lastCheckedAt: new Date(),
              ...(ex
                ? {
                    exitPrice: ex.price,
                    exitAt: new Date(Math.min(bars[ex.index].timestamp + HOUR, now)),
                    resultPct: ((ex.price - e.entry) / e.entry) * 100,
                    exitReason: ex.reason === 'stop' ? `Stop (${p.slMult}× C1 abaixo do mínimo de C1)` : `Alvo (${p.tpMult}× C1)`,
                  }
                : {}),
              extraInfo: JSON.stringify(info),
            },
          });
          stats.opened++;
          if (!ex) {
            openCount++;
            // Bybit: só sinais da última vela fechada e com o preço ainda perto da entrada
            if (tradeEntries) {
              const fresh = k === bars.length - 1 && bars[k].timestamp === lastClosedBar;
              let reason: string | null = fresh ? null : 'Sinal de uma vela anterior (só entra na Bybit na hora do sinal)';
              let live = 0;
              if (!reason) {
                live = await fetchCurrentPrice(symbol);
                const rng = e.c1High - e.c1Low;
                if (live <= e.stop * 1.002) reason = `Preço ${live} já no stop (${e.stop.toPrecision(5)})`;
                else if (live >= e.target) reason = `Preço ${live} já no alvo`;
                else if (live > e.entry + rng) reason = `Preço ${live} fugiu da entrada (${e.entry.toPrecision(5)} + 1× C1)`;
              }
              if (reason) {
                await prisma.signal.update({ where: { id: created.id }, data: { execStatus: 'SKIPPED', execError: reason } });
              } else {
                await openPosition(created, live, { tpsl: { stop: e.stop, target: e.target } });
              }
            }
            return; // posição aberta: mais nenhuma entrada nesta moeda
          }
          stats.closed++;
          k = ex.index; // próxima entrada só depois da vela de saída
        }
      } catch (error) {
        console.error(`[${velaFundo.name}] erro em ${symbol}:`, error instanceof Error ? error.message : error);
      }
    });
    return stats;
  },
};
