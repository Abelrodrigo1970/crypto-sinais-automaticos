import type { AnyStrategyDefinition } from './types';
import { ibs } from './ibs';
import { rma } from './rma';
import { rsi2 } from './rsi2';
import { pullback } from './pullback';
import { delev } from './delev';
import { scanner10 } from './scanner10';
import { shortWeak } from './shortWeak';

/**
 * Registo de estratégias. Cada estratégia nova é um ficheiro em lib/strategies/
 * que exporta um StrategyDefinition e é adicionado a esta lista.
 * Ao correr o motor, cada entrada é sincronizada com a tabela Strategy.
 */
// 23/12/2026: Pump24 Top1, RSI queda de 70 e RSI 60 top 11–30 retiradas (frágeis no backtest de 2 anos);
// 27/12/2026: Momentum de resíduos retirado (em papel −1,74%/trade desde out/2026).
// Pullback forte fica só a fechar as posições abertas (pode ter ordens reais), sem entradas novas.
export const STRATEGIES: AnyStrategyDefinition[] = [rsi2, ibs, rma, pullback, delev, scanner10, shortWeak];

export function getStrategyDefinition(name: string): AnyStrategyDefinition | undefined {
  return STRATEGIES.find((s) => s.name === name);
}
