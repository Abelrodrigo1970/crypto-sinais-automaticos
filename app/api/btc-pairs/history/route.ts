import { NextRequest, NextResponse } from 'next/server';
import { prisma } from '@/lib/db';

export const dynamic = 'force-dynamic';

/** Listas guardadas (sem os pares), mais recente primeiro. `?kind=weekly|4h` filtra. */
export async function GET(request: NextRequest) {
  const kind = request.nextUrl.searchParams.get('kind');
  const rows = await prisma.btcPairsSnapshot.findMany({
    where: kind ? { kind } : undefined,
    orderBy: { takenAt: 'desc' },
    select: { id: true, takenAt: true, kind: true, btcPrice: true, count: true },
  });
  return NextResponse.json({ snapshots: rows });
}
