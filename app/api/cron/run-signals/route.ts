import { NextRequest, NextResponse } from 'next/server';
import { runAllStrategies } from '@/lib/signalEngine';
import { update24hResults, updateMissingHighLow24h } from '@/lib/update24hResults';
import { ensure4hBtcSnapshots, ensureWeeklyBtcSnapshots } from '@/lib/btcPairsHistory';

/**
 * Executa sinais em background (fire-and-forget).
 * Evita timeout 502 - Railway/proxy timeout ~60-120s, processamento leva ~10-15 min.
 */
async function runSignalsInBackground(hour: number, minute: number): Promise<void> {
  try {
    console.log('[Run-Signals BG] Iniciando motor de sinais...');
    const signalsCreated = await runAllStrategies();

    const update24h = await update24hResults();

    // Lista semanal dos pares BTC (segunda-feira 01:00 de Lisboa); só trabalha quando falta uma
    await ensureWeeklyBtcSnapshots().catch((e) => console.error('[Pares BTC] erro nas listas semanais:', e));
    // Lista de 4 em 4 horas (00/04/08/12/16/20 UTC) para o histórico
    await ensure4hBtcSnapshots().catch((e) => console.error('[Pares BTC] erro nas listas de 4h:', e));

    let updateHighLow = { updated: 0, errors: 0 };
    if (hour === 8 && minute < 10) {
      updateHighLow = await updateMissingHighLow24h();
    }

    console.log(
      `[Run-Signals BG] Concluído: ${signalsCreated} sinais, 24h: ${update24h.updated}, high/low: ${updateHighLow.updated}`
    );
  } catch (error) {
    console.error('[Run-Signals BG] Erro fatal:', error);
  }
}

/**
 * Endpoint de cron principal: estratégias ativas em background (evita timeout 502).
 */
export async function GET(request: NextRequest) {
  try {
    const authHeader = request.headers.get('authorization');
    const cronSecret = process.env.CRON_SECRET;

    if (cronSecret && authHeader !== `Bearer ${cronSecret}`) {
      return NextResponse.json({ error: 'Não autorizado' }, { status: 401 });
    }

    const now = new Date();
    const hour = now.getHours();
    const minute = now.getMinutes();

    // Fire-and-forget: responde imediatamente, processa em background
    runSignalsInBackground(hour, minute);

    return NextResponse.json({
      success: true,
      message: 'Processamento iniciado em background (estratégias ativas)',
      executedAt: now.toISOString(),
      nextExecution: `${(hour + 1) % 24}:00`,
    });
  } catch (error) {
    console.error('Erro no cron job:', error);
    return NextResponse.json(
      {
        error: 'Ocorreu um erro ao executar cron job',
        details: error instanceof Error ? error.message : 'Erro desconhecido',
      },
      { status: 500 }
    );
  }
}

