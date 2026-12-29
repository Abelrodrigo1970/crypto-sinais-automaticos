/**
 * Execução das posições na Bybit. Uma entrada só é enviada com as três chaves ligadas:
 * BYBIT_TRADING_ENABLED=true, interruptor global (TradingControl) e Strategy.tradingOn.
 * Desligar o interruptor bloqueia entradas novas; as posições já executadas continuam a ser
 * fechadas pela regra da estratégia (só exigem BYBIT_TRADING_ENABLED e credenciais).
 */

import type { Signal } from '@prisma/client';
import { prisma } from './db';
import {
  BybitError,
  getInstrumentRules,
  getOrderByLinkId,
  getPositionSize,
  getWallet,
  hasCredentials,
  isTestnet,
  placeIocOrder,
  setLeverage,
} from './bybitClient';

export function tradingConfig() {
  const num = (v: string | undefined, d: number) => (v && Number.isFinite(+v) ? +v : d);
  return {
    envEnabled: process.env.BYBIT_TRADING_ENABLED === 'true',
    hasCredentials: hasCredentials(),
    testnet: isTestnet(),
    /** Tamanho fixo de cada posição em USDT (valor da posição, não a margem); 0 = usar % do saldo */
    positionUsdt: num(process.env.BYBIT_POSITION_USDT, 80),
    positionPct: num(process.env.BYBIT_POSITION_PCT, 2),
    maxPositions: num(process.env.BYBIT_MAX_POSITIONS, 50),
    leverage: num(process.env.BYBIT_LEVERAGE, 5),
    maxSlippagePct: num(process.env.BYBIT_MAX_SLIPPAGE_PCT, 0.5),
  };
}

export async function getTradingSwitch(): Promise<boolean> {
  const row = await prisma.tradingControl.findUnique({ where: { id: 1 } });
  return row?.bybitTradingOn ?? false;
}

export async function setTradingSwitch(on: boolean): Promise<boolean> {
  const row = await prisma.tradingControl.upsert({
    where: { id: 1 },
    create: { id: 1, bybitTradingOn: on },
    update: { bybitTradingOn: on },
  });
  return row.bybitTradingOn;
}

/** Pode abrir posições novas para esta estratégia? */
export async function canOpen(strategyTradingOn: boolean): Promise<boolean> {
  const cfg = tradingConfig();
  return cfg.envEnabled && cfg.hasCredentials && strategyTradingOn && (await getTradingSwitch());
}

/** Pode enviar ordens de saída? */
export function canClose(): boolean {
  const cfg = tradingConfig();
  return cfg.envEnabled && cfg.hasCredentials;
}

const OPEN_EXEC = ['FILLED', 'PARTIAL'];

function roundDown(v: number, step: number): number {
  return Math.floor(v / step + 1e-9) * step;
}
function roundUp(v: number, step: number): number {
  return Math.ceil(v / step - 1e-9) * step;
}
function fmt(v: number, step: number): string {
  const decimals = Math.max(0, Math.ceil(-Math.log10(step) - 1e-9));
  return v.toFixed(decimals);
}

async function waitFill(symbol: string, linkId: string) {
  for (let i = 0; i < 6; i++) {
    await new Promise((r) => setTimeout(r, 400 + i * 300));
    const o = await getOrderByLinkId(symbol, linkId);
    if (o && !['New', 'PartiallyFilled', 'Created', 'Untriggered'].includes(o.orderStatus)) return o;
  }
  return getOrderByLinkId(symbol, linkId);
}

function errText(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

// Aberturas em fila: o limite de posições e o saldo são verificados uma a uma
let openQueue: Promise<void> = Promise.resolve();

/** Abre na Bybit a posição de um sinal acabado de criar */
export interface OpenOptions {
  /** Stop e alvo colocados na Bybit com a entrada (disparam a qualquer hora, não só quando o motor corre) */
  tpsl?: { stop: number; target: number };
}

export function openPosition(sig: Signal, refPrice?: number, opts: OpenOptions = {}): Promise<void> {
  const run = openQueue.then(() => openPositionNow(sig, refPrice, opts));
  openQueue = run.catch(() => undefined);
  return run;
}

/** refPrice: preço de referência para o limite e a quantidade (por omissão o preço de entrada do sinal) */
async function openPositionNow(sig: Signal, refPrice?: number, opts: OpenOptions = {}): Promise<void> {
  const cfg = tradingConfig();
  const skip = (reason: string) =>
    prisma.signal.update({ where: { id: sig.id }, data: { execStatus: 'SKIPPED', execError: reason } });

  const openCount = await prisma.signal.count({ where: { execStatus: { in: OPEN_EXEC } } });
  if (openCount >= cfg.maxPositions) {
    await skip(`Máximo de ${cfg.maxPositions} posições abertas na Bybit`);
    return;
  }

  // Conta em modo unidirecional: um sinal no sentido contrário de uma posição já executada no mesmo símbolo iria anulá-la
  const opposite = await prisma.signal.findFirst({
    where: { symbol: sig.symbol, execStatus: { in: OPEN_EXEC }, direction: sig.direction === 'BUY' ? 'SELL' : 'BUY' },
    select: { strategyName: true },
  });
  if (opposite) {
    await skip(`Já há uma posição ${sig.direction === 'BUY' ? 'short' : 'long'} executada em ${sig.symbol} (${opposite.strategyName})`);
    return;
  }

  // Posições com stop/alvo na Bybit (vela_de_fundo) não podem partilhar o símbolo com outra posição executada:
  // o stop/alvo e a confirmação do fecho pelo tamanho da posição deixavam de ser fiáveis.
  const sameSymbol = await prisma.signal.findMany({
    where: { symbol: sig.symbol, execStatus: { in: OPEN_EXEC }, id: { not: sig.id } },
    select: { strategyName: true, extraInfo: true },
  });
  const tpslHolder = sameSymbol.find((s) => (s.extraInfo ?? '').includes('"exchangeTpsl":true'));
  if (tpslHolder || (opts.tpsl && sameSymbol.length)) {
    await skip(`Já há uma posição executada em ${sig.symbol} (${(tpslHolder ?? sameSymbol[0]).strategyName})`);
    return;
  }

  const linkId = `${sig.id}-in`;
  try {
    const [wallet, rules] = await Promise.all([getWallet(), getInstrumentRules(sig.symbol)]);
    // Tamanho fixo (BYBIT_POSITION_USDT, por omissão 80 USDT a 5x = 16 USDT de margem) igual para todas as estratégias.
    // Com BYBIT_POSITION_USDT=0 volta ao tamanho em % do saldo (sizePct/leverage do extraInfo nas estratégias de carteira).
    let info: { sizePct?: unknown; leverage?: unknown; usdtMult?: unknown } = {};
    try {
      info = JSON.parse(sig.extraInfo || '{}');
    } catch {
      /* sem extraInfo */
    }
    const fixed = cfg.positionUsdt > 0;
    const sizePct = typeof info.sizePct === 'number' && info.sizePct > 0 ? info.sizePct : cfg.positionPct;
    const wanted = fixed ? cfg.leverage : typeof info.leverage === 'number' && info.leverage > 0 ? info.leverage : cfg.leverage;
    const leverage = Math.min(wanted, rules.maxLeverage);
    // usdtMult: múltiplos do tamanho fixo (ex.: o long de BTC que cobre o cabaz de N shorts vale N posições)
    const mult = typeof info.usdtMult === 'number' && info.usdtMult > 0 ? info.usdtMult : 1;
    const notional = Math.min(
      fixed ? cfg.positionUsdt * mult : (wallet.totalEquity * sizePct) / 100,
      wallet.totalAvailableBalance * leverage * 0.95
    );
    const ref = refPrice && refPrice > 0 ? refPrice : sig.entryPrice;
    // Limite IOC: compra até ref + slippage; venda (short) até ref − slippage
    const limit =
      sig.direction === 'BUY'
        ? roundUp(ref * (1 + cfg.maxSlippagePct / 100), rules.tickSize)
        : roundDown(ref * (1 - cfg.maxSlippagePct / 100), rules.tickSize);
    const qty = Math.min(roundDown(notional / ref, rules.qtyStep), roundDown(rules.maxMktOrderQty, rules.qtyStep));
    if (qty < rules.minOrderQty || qty * ref < rules.minNotional) {
      await skip(`Posição de ${notional.toFixed(2)} USDT abaixo do mínimo da Bybit (${rules.minOrderQty} unid. / ${rules.minNotional} USDT)`);
      return;
    }

    await setLeverage(sig.symbol, leverage);
    await placeIocOrder({
      symbol: sig.symbol,
      side: sig.direction === 'BUY' ? 'Buy' : 'Sell',
      qty: fmt(qty, rules.qtyStep),
      price: fmt(limit, rules.tickSize),
      reduceOnly: false,
      orderLinkId: linkId,
      ...(opts.tpsl
        ? { stopLoss: fmt(roundDown(opts.tpsl.stop, rules.tickSize), rules.tickSize), takeProfit: fmt(roundUp(opts.tpsl.target, rules.tickSize), rules.tickSize) }
        : {}),
    });
    const fill = await waitFill(sig.symbol, linkId);
    if (!fill || fill.cumExecQty <= 0) {
      await prisma.signal.update({
        where: { id: sig.id },
        data: { execStatus: 'FAILED', execError: `Não executou até ${fmt(limit, rules.tickSize)} (slippage máx. ${cfg.maxSlippagePct}%)` },
      });
      return;
    }
    await prisma.signal.update({
      where: { id: sig.id },
      data: {
        execStatus: fill.cumExecQty < qty - rules.qtyStep / 2 ? 'PARTIAL' : 'FILLED',
        execQty: fill.cumExecQty,
        execEntryPrice: fill.avgPrice,
        execError: null,
      },
    });
  } catch (error) {
    // A ordem pode ter chegado à Bybit mesmo com erro de rede: confirmar pelo orderLinkId
    let fill = null;
    try {
      fill = await getOrderByLinkId(sig.symbol, linkId);
    } catch {
      /* sem confirmação */
    }
    await prisma.signal.update({
      where: { id: sig.id },
      data:
        fill && fill.cumExecQty > 0
          ? { execStatus: 'FILLED', execQty: fill.cumExecQty, execEntryPrice: fill.avgPrice, execError: null }
          : { execStatus: 'FAILED', execError: errText(error) },
    });
  }
}

/** Fecha (ou continua a fechar) na Bybit a posição de um sinal que saiu pela regra da estratégia */
export async function closePosition(sig: Signal, price: number): Promise<void> {
  if (!sig.execQty || !sig.execEntryPrice) return;
  const cfg = tradingConfig();
  const attempt = sig.execExitAttempts + 1;
  const linkId = `${sig.id}-o${attempt}`;
  const done = sig.execExitQty ?? 0;
  try {
    const rules = await getInstrumentRules(sig.symbol);
    const held = await getPositionSize(sig.symbol);
    const remaining = Math.min(roundDown(sig.execQty - done, rules.qtyStep), held);
    if (remaining <= 0) {
      await prisma.signal.update({
        where: { id: sig.id },
        data: { execStatus: 'CLOSED', execError: done > 0 ? null : 'Posição já não existia na Bybit (fechada manualmente?)' },
      });
      return;
    }
    const sell = sig.direction === 'BUY';
    const limit = sell
      ? roundDown(price * (1 - cfg.maxSlippagePct / 100), rules.tickSize)
      : roundUp(price * (1 + cfg.maxSlippagePct / 100), rules.tickSize);
    await placeIocOrder({
      symbol: sig.symbol,
      side: sell ? 'Sell' : 'Buy',
      qty: fmt(remaining, rules.qtyStep),
      price: fmt(limit, rules.tickSize),
      reduceOnly: true,
      orderLinkId: linkId,
    });
    const fill = await waitFill(sig.symbol, linkId);
    const filled = fill?.cumExecQty ?? 0;
    const totalExit = done + filled;
    // preço médio de saída ponderado entre tentativas
    const exitPrice =
      filled > 0 ? ((sig.execExitPrice ?? 0) * done + fill!.avgPrice * filled) / totalExit : sig.execExitPrice;
    const closed = totalExit >= sig.execQty - rules.qtyStep / 2;
    await prisma.signal.update({
      where: { id: sig.id },
      data: {
        execExitAttempts: attempt,
        execExitQty: totalExit,
        execExitPrice: exitPrice,
        execStatus: closed ? 'CLOSED' : filled > 0 ? 'EXIT_PARTIAL' : 'EXIT_FAILED',
        execResultPct:
          closed && exitPrice
            ? ((exitPrice - sig.execEntryPrice) / sig.execEntryPrice) * 100 * (sell ? 1 : -1)
            : null,
        execError: closed ? null : `Saída por executar: ${fmt(sig.execQty - totalExit, rules.qtyStep)} unid. (repete na próxima corrida)`,
      },
    });
  } catch (error) {
    await prisma.signal.update({
      where: { id: sig.id },
      data: {
        execExitAttempts: attempt,
        execStatus: 'EXIT_FAILED',
        execError: `${errText(error)} (repete na próxima corrida)`,
      },
    });
    if (error instanceof BybitError) console.error(`[bybit] saída ${sig.symbol}:`, error.message);
  }
}

/**
 * Venda parcial (reduce-only) de uma fração da posição executada — para estratégias com saídas por tranches.
 * Não mexe no execStatus: se falhar, a saída final (closePosition) vende o que faltar.
 */
export async function reducePosition(sig: Signal, frac: number, price: number): Promise<void> {
  if (!sig.execQty || !sig.execEntryPrice || frac <= 0) return;
  const cfg = tradingConfig();
  const attempt = sig.execExitAttempts + 1;
  const linkId = `${sig.id}-p${attempt}`;
  const done = sig.execExitQty ?? 0;
  try {
    const rules = await getInstrumentRules(sig.symbol);
    const held = await getPositionSize(sig.symbol);
    const qty = Math.min(roundDown(sig.execQty * frac, rules.qtyStep), roundDown(sig.execQty - done, rules.qtyStep), held);
    if (qty < rules.minOrderQty) return; // tranche abaixo do mínimo: fica para a saída final
    const sell = sig.direction === 'BUY';
    const limit = sell
      ? roundDown(price * (1 - cfg.maxSlippagePct / 100), rules.tickSize)
      : roundUp(price * (1 + cfg.maxSlippagePct / 100), rules.tickSize);
    await placeIocOrder({
      symbol: sig.symbol,
      side: sell ? 'Sell' : 'Buy',
      qty: fmt(qty, rules.qtyStep),
      price: fmt(limit, rules.tickSize),
      reduceOnly: true,
      orderLinkId: linkId,
    });
    const fill = await waitFill(sig.symbol, linkId);
    const filled = fill?.cumExecQty ?? 0;
    const total = done + filled;
    await prisma.signal.update({
      where: { id: sig.id },
      data: {
        execExitAttempts: attempt,
        execExitQty: total,
        execExitPrice: filled > 0 ? ((sig.execExitPrice ?? 0) * done + fill!.avgPrice * filled) / total : sig.execExitPrice,
        execError: filled > 0 ? null : `Venda parcial não executou até ${fmt(limit, rules.tickSize)}`,
      },
    });
  } catch (error) {
    await prisma.signal.update({
      where: { id: sig.id },
      data: { execExitAttempts: attempt, execError: `Venda parcial: ${errText(error)}` },
    });
  }
}

/**
 * Posição com stop/alvo na Bybit: quando a regra da estratégia já saiu, confirma pelo tamanho da posição.
 * Sem posição → a Bybit já executou o stop/alvo (fica com o preço da regra); com posição → fecha a mercado.
 */
export async function settleExchangeTpsl(sig: Signal, rulePrice: number, livePrice: number): Promise<void> {
  if (!sig.execQty || !sig.execEntryPrice) return;
  try {
    const rules = await getInstrumentRules(sig.symbol);
    const held = await getPositionSize(sig.symbol);
    if (held < rules.minOrderQty) {
      const sell = sig.direction === 'BUY';
      await prisma.signal.update({
        where: { id: sig.id },
        data: {
          execStatus: 'CLOSED',
          execExitQty: sig.execQty,
          execExitPrice: rulePrice,
          execResultPct: ((rulePrice - sig.execEntryPrice) / sig.execEntryPrice) * 100 * (sell ? 1 : -1),
          execError: null,
        },
      });
      return;
    }
  } catch (error) {
    await prisma.signal.update({ where: { id: sig.id }, data: { execStatus: 'EXIT_FAILED', execError: `${errText(error)} (repete na próxima corrida)` } });
    return;
  }
  await closePosition(sig, livePrice);
}

export const EXIT_RETRY_STATUSES = ['EXIT_FAILED', 'EXIT_PARTIAL'];
