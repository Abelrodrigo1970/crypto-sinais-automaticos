import type { AnyStrategyDefinition } from './types';
import { ibs } from './ibs';
import { rma } from './rma';
import { rsi2 } from './rsi2';
import { pullback } from './pullback';
import { delev } from './delev';
import { scanner10 } from './scanner10';
import { shortWeak } from './shortWeak';
import { velaFundo } from './velaFundo';
import { topBtc30 } from './topBtc30';
import { rcm150 } from './rcm150';
import { pumpShort } from './pumpShort';

/**
 * Registo de estratégias. Cada estratégia nova é um ficheiro em lib/strategies/
 * que exporta um StrategyDefinition e é adicionado a esta lista.
 * Ao correr o motor, cada entrada é sincronizada com a tabela Strategy.
 */
// 23/12/2026: Pump24 Top1, RSI queda de 70 e RSI 60 top 11–30 retiradas (frágeis no backtest de 2 anos);
// 27/12/2026: Momentum de resíduos retirado (em papel −1,74%/trade desde out/2026).
// Pullback forte reativado em papel a 28/12/2026.
// 28/12/2026: vela_de_fundo 1h (lista vf_1h_top50), só em papel.
// 29/12/2026: Top 20 pares BTC (30 dias), carteira só em papel.
// 01/01/2027: pump_short5% (short depois de +5% sobre o alerta do pump-alert), só em papel.
// 31/12/2026: RCM150 (Rel. Momentum Accel no top 150 vs BTC semanal, filtro 14 dias), só em papel.
export const STRATEGIES: AnyStrategyDefinition[] = [rsi2, ibs, rma, pullback, delev, scanner10, shortWeak, velaFundo, topBtc30, rcm150, pumpShort];

export function getStrategyDefinition(name: string): AnyStrategyDefinition | undefined {
  return STRATEGIES.find((s) => s.name === name);
}
