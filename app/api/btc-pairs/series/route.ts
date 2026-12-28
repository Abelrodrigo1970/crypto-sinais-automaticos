import { NextRequest, NextResponse } from 'next/server';
import { prisma } from '@/lib/db';
import type { BtcPair } from '@/lib/btcPairs';

export const dynamic = 'force-dynamic';

/**
 * Série histórica de uma ou mais moedas a partir das listas guardadas (base para estratégias e alertas).
 * GET /api/btc-pairs/series?symbols=SOLUSDT,ETHUSDT&days=30&kind=4h
 * kind: "4h" (por omissão), "weekly" ou "all"; days: 1–400 (por omissão 30).
 */
export async function GET(request: NextRequest) {
  const sp = request.nextUrl.searchParams;
  const symbols = (sp.get('symbols') ?? '')
    .split(',')
    .map((s) => s.trim().toUpperCase())
    .filter(Boolean)
    .map((s) => (s.endsWith('USDT') ? s : `${s}USDT`));
  if (!symbols.length) return NextResponse.json({ error: 'symbols em falta (ex.: ?symbols=SOLUSDT,ETH)' }, { status: 400 });
  const days = Math.min(400, Math.max(1, Number(sp.get('days')) || 30));
  const kind = sp.get('kind') ?? '4h';
  const rows = await prisma.btcPairsSnapshot.findMany({
    where: { takenAt: { gte: new Date(Date.now() - days * 86_400_000) }, ...(kind === 'all' ? {} : { kind }) },
    orderBy: { takenAt: 'asc' },
  });
  const want = new Set(symbols);
  const series: Record<string, Array<Omit<BtcPair, 'symbol' | 'base' | 'realPair'> & { t: string; btcPrice: number }>> = {};
  for (const s of symbols) series[s] = [];
  for (const r of rows) {
    for (const p of JSON.parse(r.data) as BtcPair[]) {
      if (!want.has(p.symbol)) continue;
      series[p.symbol].push({
        t: r.takenAt.toISOString(),
        btcPrice: r.btcPrice,
        ratio: p.ratio,
        priceUsdt: p.priceUsdt,
        turnover24h: p.turnover24h,
        chgUsdt24h: p.chgUsdt24h,
        chg24h: p.chg24h,
        chg7d: p.chg7d,
        chg30d: p.chg30d,
        fromHigh30d: p.fromHigh30d,
      });
    }
  }
  return NextResponse.json({ kind, days, snapshots: rows.length, series });
}
