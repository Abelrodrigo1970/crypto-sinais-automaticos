import { NextRequest, NextResponse } from 'next/server';
import { prisma } from '@/lib/db';
import { fetchCurrentPrice } from '@/lib/marketData';
import { getInstrumentRules, getWallet } from '@/lib/bybitClient';
import { openPosition, tradingConfig } from '@/lib/bybitTrading';

export const dynamic = 'force-dynamic';

/** Estratégias sem gestão de saída na Bybit (uma posição real ficaria órfã) */
const NOT_EXECUTABLE = ['VELA_DE_FUNDO_1H', 'TOP20_BTC_30D']; // entra só pelo motor (sinal da última hora, com stop/alvo na Bybit)

/**
 * Envia para a Bybit a entrada de um sinal OPEN já existente que ainda não foi executado (teste da execução real).
 * Usa o preço atual como referência do limite IOC. Exige BYBIT_TRADING_ENABLED e chaves; ignora o interruptor global.
 * GET  /api/execute-signal?id=ID   → simulação (o que seria enviado)
 * POST /api/execute-signal?id=ID   → envia a ordem
 * (protegido pelo ACCESS_CODE via middleware)
 */
async function handle(request: NextRequest, apply: boolean) {
  const id = request.nextUrl.searchParams.get('id');
  if (!id) return NextResponse.json({ error: 'id em falta' }, { status: 400 });
  const sig = await prisma.signal.findUnique({ where: { id }, include: { strategy: { select: { name: true } } } });
  if (!sig) return NextResponse.json({ error: 'sinal não existe' }, { status: 404 });
  const cfg = tradingConfig();
  const problems: string[] = [];
  if (!cfg.envEnabled) problems.push('BYBIT_TRADING_ENABLED não está a true');
  if (!cfg.hasCredentials) problems.push('sem chaves API');
  if (sig.status !== 'OPEN') problems.push(`sinal ${sig.status}`);
  if (sig.execStatus != null) problems.push(`já tem execução (${sig.execStatus})`);
  if (NOT_EXECUTABLE.includes(sig.strategy.name)) problems.push(`${sig.strategy.name} não gere saídas na Bybit`);
  const [price, rules, wallet] = await Promise.all([fetchCurrentPrice(sig.symbol), getInstrumentRules(sig.symbol), cfg.hasCredentials ? getWallet() : null]);
  const lev = Math.min(cfg.leverage, rules.maxLeverage);
  const preview = {
    id: sig.id, strategy: sig.strategy.name, symbol: sig.symbol, direction: sig.direction, signalPrice: sig.entryPrice, price,
    movePct: ((price - sig.entryPrice) / sig.entryPrice) * 100, notional: cfg.positionUsdt, leverage: lev, margin: cfg.positionUsdt / lev,
    qtyApprox: cfg.positionUsdt / price, rules, wallet,
  };
  if (!apply || problems.length) return NextResponse.json({ apply: false, problems, preview });
  await openPosition(sig, price);
  const after = await prisma.signal.findUnique({
    where: { id },
    select: { execStatus: true, execQty: true, execEntryPrice: true, execError: true },
  });
  return NextResponse.json({ apply: true, preview, result: after });
}

export async function GET(request: NextRequest) {
  return handle(request, false);
}

export async function POST(request: NextRequest) {
  return handle(request, true);
}
