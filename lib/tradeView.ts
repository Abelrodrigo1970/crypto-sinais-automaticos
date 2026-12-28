// Tipos e formatação partilhados pela página Estratégias e pela janela de métricas de cada estratégia.

export type Trade = {
  id: string;
  symbol: string;
  direction: 'BUY' | 'SELL';
  status: 'OPEN' | 'CLOSED';
  openedAt: string;
  closedAt: string | null;
  entryPrice: number;
  exitPrice: number | null;
  grossPct: number | null;
  feesPct: number;
  slipPct: number;
  fundingPct: number;
  resultPct: number | null;
  weightPct: number;
  hours: number;
  exitReason: string | null;
  execStatus: string | null;
  executed: boolean;
  left: number;
};

export type Stat = { n: number; mean: number; median: number; winRate: number; sum: number; best: number; worst: number } | null;

export type PerfRow = {
  /** Nome de exibição */
  name: string;
  /** Código da estratégia no registo */
  code: string;
  signals: number;
  days: number;
  closed: Stat;
  open: Stat;
  all: Stat;
  medianHoursClosed: number | null;
  executedCount: number;
  trades: Trade[];
};

/** Valor de cada posição em USDT (igual ao BYBIT_POSITION_USDT da execução) */
export const TRADE_USDT = 80;

export const usdtOf = (t: Trade) => ((t.resultPct ?? 0) / 100) * TRADE_USDT;

export const pct = (v: number | null | undefined, d = 2) =>
  v == null || Number.isNaN(v)
    ? '—'
    : `${v >= 0 ? '+' : ''}${v.toLocaleString('pt-PT', { minimumFractionDigits: d, maximumFractionDigits: d })}%`;

export const usd = (v: number | null | undefined, d = 2) =>
  v == null || Number.isNaN(v)
    ? '—'
    : `${v >= 0 ? '+' : '−'}${Math.abs(v).toLocaleString('pt-PT', { minimumFractionDigits: d, maximumFractionDigits: d })} USDT`;

export const tone = (v: number | null | undefined) =>
  v == null
    ? 'text-gray-500'
    : v > 0
      ? 'text-green-600 dark:text-green-400'
      : v < 0
        ? 'text-red-600 dark:text-red-400'
        : 'text-gray-700 dark:text-gray-300';

const TZ = 'Europe/Lisbon';
export const fmtDate = (iso: string | null) =>
  iso
    ? new Date(iso).toLocaleString('pt-PT', { day: '2-digit', month: '2-digit', year: '2-digit', hour: '2-digit', minute: '2-digit', timeZone: TZ })
    : '—';
export const fmtHours = (h: number | null) => (h == null ? '—' : h < 48 ? `${Math.round(h)}h` : `${(h / 24).toFixed(1)}d`);
export const fmtPrice = (v: number | null) =>
  v == null ? '—' : v.toLocaleString('pt-PT', { maximumSignificantDigits: 6 });

/** Hora (0–23) e dia da semana (0 = segunda) em Lisboa */
export function lisbonParts(iso: string): { hour: number; weekday: number; day: string } {
  const d = new Date(iso);
  const hour = parseInt(d.toLocaleString('en-GB', { hour: '2-digit', hour12: false, timeZone: TZ }), 10) % 24;
  const wd = d.toLocaleString('en-GB', { weekday: 'short', timeZone: TZ });
  const weekday = ['Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat', 'Sun'].indexOf(wd);
  const day = d.toLocaleDateString('en-CA', { timeZone: TZ });
  return { hour, weekday, day };
}

export const execLabel = (s: string | null) =>
  s == null
    ? 'papel'
    : ({ FILLED: 'Bybit aberta', PARTIAL: 'Bybit parcial', CLOSED: 'Bybit fechada', SKIPPED: 'não enviada', FAILED: 'falhou', EXIT_FAILED: 'saída falhou', EXIT_PARTIAL: 'saída parcial' } as Record<string, string>)[s] ?? s;
