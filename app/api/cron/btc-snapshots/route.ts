import { NextRequest, NextResponse } from 'next/server';
import { ensure4hBtcSnapshots, ensureWeeklyBtcSnapshots } from '@/lib/btcPairsHistory';

export const dynamic = 'force-dynamic';

/**
 * Cria as listas dos pares BTC em falta: semanais (segundas-feiras 01:00 de Lisboa, desde 1 de setembro) e de 4 em 4 horas (últimas 24h).
 * Corre em background; o cron de hora a hora (run-signals) também o chama.
 */
export async function GET(request: NextRequest) {
  const cronSecret = process.env.CRON_SECRET;
  if (cronSecret && request.headers.get('authorization') !== `Bearer ${cronSecret}`) {
    return NextResponse.json({ error: 'Não autorizado' }, { status: 401 });
  }
  void ensureWeeklyBtcSnapshots()
    .catch((e) => console.error('[Pares BTC] erro nas listas semanais:', e))
    .then(() => ensure4hBtcSnapshots())
    .catch((e) => console.error('[Pares BTC] erro nas listas de 4h:', e));
  return NextResponse.json({ success: true, message: 'Listas semanais e de 4h em atualização (background)' });
}
