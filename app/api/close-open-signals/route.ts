import { NextRequest, NextResponse } from 'next/server';
import { prisma } from '@/lib/db';
import { fetchCurrentPrice } from '@/lib/marketData';

export const dynamic = 'force-dynamic';

/**
 * Fecha (só na BD, ao preço atual da Bybit) os sinais OPEN de uma estratégia — para limpar posições de papel
 * que ficaram presas quando a estratégia foi desligada (o motor só gere estratégias ativas).
 * Não toca em sinais com execução real (execStatus FILLED/PARTIAL): esses são só reportados.
 *
 * GET  /api/close-open-signals?strategy=NAME   → simulação
 * POST /api/close-open-signals?strategy=NAME   → fecha
 * (protegido pelo ACCESS_CODE via middleware)
 */
async function handle(request: NextRequest, apply: boolean) {
  const name = request.nextUrl.searchParams.get('strategy');
  if (!name) return NextResponse.json({ error: 'strategy em falta' }, { status: 400 });
  const strategy = await prisma.strategy.findUnique({ where: { name } });
  if (!strategy) return NextResponse.json({ error: `estratégia ${name} não existe` }, { status: 404 });

  const open = await prisma.signal.findMany({ where: { strategyId: strategy.id, status: 'OPEN' } });
  const out: Array<Record<string, unknown>> = [];
  for (const sig of open) {
    const real = sig.execStatus != null && ['FILLED', 'PARTIAL'].includes(sig.execStatus);
    const row: Record<string, unknown> = { symbol: sig.symbol, direction: sig.direction, entry: sig.entryPrice, openedAt: sig.generatedAt };
    if (real) {
      row.acao = `execução real (${sig.execStatus}) — não mexi`;
      out.push(row);
      continue;
    }
    try {
      const price = await fetchCurrentPrice(sig.symbol);
      const resultPct = ((price - sig.entryPrice) / sig.entryPrice) * 100 * (sig.direction === 'BUY' ? 1 : -1);
      row.exit = price;
      row.resultPct = resultPct;
      if (apply) {
        await prisma.signal.update({
          where: { id: sig.id },
          data: {
            status: 'CLOSED',
            exitPrice: price,
            exitAt: new Date(),
            resultPct,
            exitReason: 'Fechado à mão (estratégia desligada, posição de papel presa)',
            lastCheckedAt: new Date(),
          },
        });
        row.acao = 'fechado';
      } else row.acao = 'simulação';
    } catch (e) {
      row.acao = `erro: ${e instanceof Error ? e.message : String(e)}`;
    }
    out.push(row);
  }
  return NextResponse.json({ strategy: name, apply, total: out.length, sinais: out });
}

export async function GET(request: NextRequest) {
  return handle(request, false);
}

export async function POST(request: NextRequest) {
  return handle(request, true);
}
