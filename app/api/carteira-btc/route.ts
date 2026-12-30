import { NextResponse } from 'next/server';
import { prisma } from '@/lib/db';
import { fetchFunding } from '@/lib/bybitFunding';
import { mapLimit } from '@/lib/strategies/scanner10';
import { CAPITAL, cashOf, lastPrices, parse, topBtc30 } from '@/lib/strategies/topBtc30';

export const dynamic = 'force-dynamic';

/** Custos por lado (comissão taker + deslize), como na página Estratégias */
const COST_SIDE = (0.055 + 0.05) / 100;
const HOUR = 3_600_000;

/**
 * Estado da carteira em papel Top 20 pares BTC (30 dias): posições ao preço atual, caixa, custos estimados
 * (comissões, deslize e funding), trocas passadas e comparação com o BTC desde o início.
 */
export async function GET() {
  try {
    const strategy = await prisma.strategy.findUnique({ where: { name: topBtc30.name } });
    if (!strategy) return NextResponse.json({ error: 'Estratégia ainda não criada' }, { status: 404 });
    const params = { ...topBtc30.defaultParams, ...parse(strategy.params) } as typeof topBtc30.defaultParams;
    const all = await prisma.signal.findMany({ where: { strategyId: strategy.id }, orderBy: { generatedAt: 'asc' } });
    const prices = await lastPrices();
    const now = Date.now();

    const cash = cashOf(all);
    let traded = 0; // volume negociado, em % do capital inicial
    const funding = new Map<string, number>(); // id -> custo de funding (% do capital inicial)
    await mapLimit(all, 8, async (s) => {
      const i = parse(s.extraInfo);
      const w = i.weightPct ?? 0;
      try {
        const end = s.exitAt ? s.exitAt.getTime() : now;
        const pts = (await fetchFunding(s.symbol, s.generatedAt.getTime())).filter((p) => p.t > s.generatedAt.getTime() && p.t <= end);
        const fills = i.fills ?? [];
        const leftAt = (t: number) => 1 - fills.filter((f) => f.at <= t).reduce((a, f) => a + f.frac, 0);
        funding.set(s.id, pts.reduce((a, p) => a + w * leftAt(p.t) * p.rate, 0));
      } catch {
        funding.set(s.id, 0);
      }
    });

    const positions = [];
    const closed = [];
    const trims = [];
    for (const s of all) {
      const i = parse(s.extraInfo);
      const w = i.weightPct ?? 0;
      const fills = i.fills ?? [];
      traded += w; // entrada
      for (const f of fills) {
        traded += w * f.frac * (f.price / s.entryPrice);
        trims.push({ symbol: s.symbol, at: new Date(f.at).toISOString(), price: f.price, frac: f.frac, valuePct: w * f.frac * (f.price / s.entryPrice) });
      }
      if (s.status === 'OPEN') {
        const price = prices.get(s.symbol) ?? s.entryPrice;
        const left = i.left ?? 1;
        const value = w * left * (price / s.entryPrice);
        const realized = fills.reduce((a, f) => a + f.frac * (f.price / s.entryPrice - 1), 0);
        positions.push({
          id: s.id,
          symbol: s.symbol,
          openedAt: s.generatedAt.toISOString(),
          entryPrice: s.entryPrice,
          price,
          weightPct: w,
          left,
          value,
          resultPct: (realized + left * (price / s.entryPrice - 1)) * 100,
          rank: i.rank ?? null,
          chg30d: i.chg30d ?? null,
          fundingPct: funding.get(s.id) ?? 0,
        });
      } else {
        const left = i.left ?? 1;
        traded += w * left * ((s.exitPrice ?? s.entryPrice) / s.entryPrice);
        closed.push({
          id: s.id,
          symbol: s.symbol,
          openedAt: s.generatedAt.toISOString(),
          closedAt: s.exitAt?.toISOString() ?? null,
          entryPrice: s.entryPrice,
          exitPrice: s.exitPrice,
          weightPct: w,
          resultPct: s.resultPct,
          pnlPct: w * ((s.resultPct ?? 0) / 100),
          reason: s.exitReason,
        });
      }
    }

    const invested = positions.reduce((a, p) => a + p.value, 0);
    const grossNav = cash + invested;
    const costs = traded * COST_SIDE + positions.reduce((a, p) => a + p.value * COST_SIDE, 0); // inclui a venda futura das abertas
    const fundingTotal = Array.from(funding.values()).reduce((a, b) => a + b, 0);
    const nav = grossNav - costs - fundingTotal;
    for (const p of positions) Object.assign(p, { navPct: (p.value / grossNav) * 100 });
    positions.sort((a, b) => b.value - a.value);
    closed.sort((a, b) => (b.closedAt ?? '').localeCompare(a.closedAt ?? ''));
    trims.sort((a, b) => b.at.localeCompare(a.at));

    // BTC desde a primeira troca
    const start = all.length ? Math.min(...all.map((s) => (s.barTime ?? s.generatedAt).getTime())) : null;
    let btc: { start: number; now: number; pct: number } | null = null;
    if (start) {
      const snap = await prisma.btcPairsSnapshot.findUnique({ where: { takenAt: new Date(start) } });
      const btcNow = prices.get('BTCUSDT');
      if (snap && btcNow) btc = { start: snap.btcPrice, now: btcNow, pct: (btcNow / snap.btcPrice - 1) * 100 };
    }

    // trocas: entradas por instante da lista e saídas por hora de saída
    const rebal = new Map<number, { at: number; in: string[]; out: string[] }>();
    const slot = (t: number) => {
      if (!rebal.has(t)) rebal.set(t, { at: t, in: [], out: [] });
      return rebal.get(t)!;
    };
    for (const s of all) {
      slot((s.barTime ?? s.generatedAt).getTime()).in.push(s.symbol);
      if (s.status === 'CLOSED') slot(parse(s.extraInfo).lastRebalance ?? s.exitAt!.getTime()).out.push(s.symbol);
    }
    const rebalances = Array.from(rebal.values()).sort((a, b) => b.at - a.at).map((r) => ({ ...r, at: new Date(r.at).toISOString() }));

    const hours = [...params.rebalanceHoursUtc].sort((a, b) => a - b);
    let next = Math.floor(now / HOUR) * HOUR + HOUR;
    while (!hours.includes(new Date(next).getUTCHours())) next += HOUR;

    return NextResponse.json({
      name: strategy.displayName,
      description: strategy.description,
      isActive: strategy.isActive,
      params,
      capital: CAPITAL,
      startedAt: start ? new Date(start).toISOString() : null,
      nextRebalance: new Date(next).toISOString(),
      grossNav,
      nav,
      cash,
      invested,
      costs,
      funding: fundingTotal,
      btc,
      positions,
      closed,
      trims,
      rebalances,
      updatedAt: new Date().toISOString(),
    });
  } catch (error) {
    console.error('Erro na carteira BTC:', error);
    return NextResponse.json({ error: 'Erro ao calcular a carteira', details: error instanceof Error ? error.message : undefined }, { status: 500 });
  }
}
