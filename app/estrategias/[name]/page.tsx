'use client';

import { useEffect, useMemo, useState } from 'react';
import Header from '@/components/Header';
import {
  PerfRow,
  TRADE_USDT,
  Trade,
  execLabel,
  fmtDate,
  fmtHours,
  fmtPrice,
  lisbonParts,
  pct,
  tone,
  usd,
  usdtOf,
} from '@/lib/tradeView';

const WEEKDAYS = ['Seg', 'Ter', 'Qua', 'Qui', 'Sex', 'Sáb', 'Dom'];

type Bucket = { label: string; n: number; wins: number; sumPct: number; usdt: number };

function bucketize(trades: Trade[], key: (t: Trade) => string, order?: string[]): Bucket[] {
  const m = new Map<string, Bucket>();
  for (const t of trades) {
    const k = key(t);
    const b = m.get(k) ?? { label: k, n: 0, wins: 0, sumPct: 0, usdt: 0 };
    b.n++;
    if ((t.resultPct ?? 0) > 0) b.wins++;
    b.sumPct += t.resultPct ?? 0;
    b.usdt += usdtOf(t);
    m.set(k, b);
  }
  const out = Array.from(m.values());
  if (order) out.sort((a, b) => order.indexOf(a.label) - order.indexOf(b.label));
  return out;
}

function durationBucket(h: number) {
  if (h < 4) return '< 4h';
  if (h < 12) return '4–12h';
  if (h < 24) return '12–24h';
  if (h < 72) return '1–3 dias';
  if (h < 168) return '3–7 dias';
  return '> 7 dias';
}
const DUR_ORDER = ['< 4h', '4–12h', '12–24h', '1–3 dias', '3–7 dias', '> 7 dias'];

export default function StrategyDetailPage({ params }: { params: { name: string } }) {
  const name = decodeURIComponent(params.name);
  const [row, setRow] = useState<PerfRow | null>(null);
  const [displayName, setDisplayName] = useState(name);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');
  const [view, setView] = useState<'all' | 'closed' | 'open'>('closed');

  useEffect(() => {
    document.title = `${name} · métricas`;
    fetch('/api/strategies')
      .then((r) => r.json())
      .then((d) => {
        const s = d.strategies?.find((x: { name: string }) => x.name === name);
        if (s) {
          setDisplayName(s.displayName);
          document.title = `${s.displayName} · métricas`;
        }
      })
      .catch(() => undefined);
    fetch(`/api/strategy-performance?strategy=${encodeURIComponent(name)}`)
      .then((r) => r.json())
      .then((d) => {
        if (d.error) setError(d.error);
        else setRow((d.strategies as PerfRow[]).find((x) => x.name === name) ?? null);
      })
      .catch((e) => setError(String(e)))
      .finally(() => setLoading(false));
  }, [name]);

  const trades = useMemo(() => (row?.trades ?? []).filter((t) => t.resultPct != null), [row]);
  const closed = useMemo(() => trades.filter((t) => t.status === 'CLOSED'), [trades]);
  const open = useMemo(() => trades.filter((t) => t.status === 'OPEN'), [trades]);
  const sample = view === 'all' ? trades : view === 'closed' ? closed : open;

  const m = useMemo(() => {
    const r = sample.map((t) => t.resultPct as number);
    const wins = r.filter((x) => x > 0);
    const losses = r.filter((x) => x <= 0);
    const gw = wins.reduce((a, b) => a + b, 0);
    const gl = -losses.reduce((a, b) => a + b, 0);
    // curva e drawdown em USDT pela ordem de fecho (abertas no fim, ao preço atual)
    const ordered = [...sample].sort((a, b) => (a.closedAt ?? '9').localeCompare(b.closedAt ?? '9') || a.openedAt.localeCompare(b.openedAt));
    let cum = 0;
    let peak = 0;
    let dd = 0;
    const curve: number[] = [0];
    for (const t of ordered) {
      cum += usdtOf(t);
      peak = Math.max(peak, cum);
      dd = Math.max(dd, peak - cum);
      curve.push(cum);
    }
    // sequências
    let streakW = 0;
    let streakL = 0;
    let cw = 0;
    let cl = 0;
    for (const t of ordered) {
      if ((t.resultPct ?? 0) > 0) {
        cw++;
        cl = 0;
      } else {
        cl++;
        cw = 0;
      }
      streakW = Math.max(streakW, cw);
      streakL = Math.max(streakL, cl);
    }
    const hours = sample.map((t) => t.hours).sort((a, b) => a - b);
    return {
      n: r.length,
      winRate: r.length ? (wins.length / r.length) * 100 : null,
      mean: r.length ? r.reduce((a, b) => a + b, 0) / r.length : null,
      avgWin: wins.length ? gw / wins.length : null,
      avgLoss: losses.length ? -gl / losses.length : null,
      pf: gl > 0 ? gw / gl : null,
      totalUsd: cum,
      dd,
      curve,
      streakW,
      streakL,
      medHours: hours.length ? hours[Math.floor(hours.length / 2)] : null,
      fees: sample.reduce((a, t) => a + t.feesPct + t.slipPct, 0) / Math.max(1, sample.length),
      funding: sample.reduce((a, t) => a + t.fundingPct, 0) / Math.max(1, sample.length),
      longs: sample.filter((t) => t.direction === 'BUY').length,
      executed: sample.filter((t) => t.execStatus != null && !['SKIPPED', 'FAILED'].includes(t.execStatus)).length,
    };
  }, [sample]);

  const top = useMemo(() => [...sample].sort((a, b) => (b.resultPct as number) - (a.resultPct as number)).slice(0, 10), [sample]);
  const bottom = useMemo(() => [...sample].sort((a, b) => (a.resultPct as number) - (b.resultPct as number)).slice(0, 10), [sample]);
  const byHour = useMemo(() => {
    const b = bucketize(sample, (t) => String(lisbonParts(t.openedAt).hour));
    return Array.from({ length: 24 }, (_, h) => b.find((x) => x.label === String(h)) ?? { label: String(h), n: 0, wins: 0, sumPct: 0, usdt: 0 });
  }, [sample]);
  const byWeekday = useMemo(() => bucketize(sample, (t) => WEEKDAYS[lisbonParts(t.openedAt).weekday], WEEKDAYS), [sample]);
  const byDuration = useMemo(() => bucketize(sample, (t) => durationBucket(t.hours), DUR_ORDER), [sample]);
  const bySide = useMemo(() => bucketize(sample, (t) => (t.direction === 'BUY' ? 'Long' : 'Short')), [sample]);
  const byMonth = useMemo(
    () => bucketize(sample, (t) => lisbonParts(t.openedAt).day.slice(0, 7)).sort((a, b) => a.label.localeCompare(b.label)),
    [sample]
  );
  const bySymbol = useMemo(() => bucketize(sample, (t) => t.symbol.replace(/USDT$/, '')).sort((a, b) => b.usdt - a.usdt), [sample]);
  const byExit = useMemo(() => bucketize(closed, (t) => t.exitReason?.split(/[(:]/)[0].trim() || '—').sort((a, b) => b.n - a.n), [closed]);

  return (
    <div className="min-h-screen bg-gray-50 dark:bg-gray-900">
      <Header />
      <main className="max-w-7xl mx-auto px-4 sm:px-6 lg:px-8 py-8">
        <a href="/estrategias" className="text-sm text-blue-600 dark:text-blue-400 hover:underline">← Estratégias</a>
        <h1 className="text-3xl font-bold text-gray-900 dark:text-white mt-2">{displayName}</h1>
        <p className="text-gray-600 dark:text-gray-400 mb-6">
          {name} · resultados líquidos de comissões, slippage e funding · {TRADE_USDT} USDT por trade · horas em Lisboa
        </p>

        {loading ? (
          <p className="text-gray-600 dark:text-gray-400">A calcular métricas…</p>
        ) : error ? (
          <p className="text-red-600">{error}</p>
        ) : !row || trades.length === 0 ? (
          <p className="text-gray-600 dark:text-gray-400">Esta estratégia ainda não tem trades.</p>
        ) : (
          <>
            <div className="flex gap-2 mb-4">
              {(
                [
                  ['closed', `Fechados (${closed.length})`],
                  ['open', `Abertos (${open.length})`],
                  ['all', `Todos (${trades.length})`],
                ] as const
              ).map(([k, label]) => (
                <button
                  key={k}
                  onClick={() => setView(k)}
                  className={`px-3 py-1.5 rounded-lg text-sm font-medium ${
                    view === k ? 'bg-blue-600 text-white' : 'bg-white dark:bg-gray-800 text-gray-700 dark:text-gray-300 border border-gray-200 dark:border-gray-700'
                  }`}
                >
                  {label}
                </button>
              ))}
            </div>

            {sample.length === 0 ? (
              <p className="text-gray-600 dark:text-gray-400">Sem trades nesta vista.</p>
            ) : (
              <>
                <div className="grid grid-cols-2 sm:grid-cols-4 lg:grid-cols-6 gap-3 mb-6">
                  <Kpi label="Trades" value={`${m.n}`} sub={`${m.longs} long · ${m.n - m.longs} short`} />
                  <Kpi label="Acerto" value={m.winRate == null ? '—' : `${m.winRate.toFixed(0)}%`} />
                  <Kpi label="Média por trade" value={pct(m.mean)} cls={tone(m.mean)} />
                  <Kpi label="Total" value={usd(m.totalUsd)} cls={tone(m.totalUsd)} />
                  <Kpi label="Profit factor" value={m.pf == null ? '—' : m.pf.toFixed(2)} cls={tone(m.pf == null ? null : m.pf - 1)} />
                  <Kpi label="Drawdown máx." value={usd(-m.dd)} cls={m.dd > 0 ? 'text-red-600 dark:text-red-400' : undefined} />
                  <Kpi label="Ganho médio" value={pct(m.avgWin)} cls={tone(m.avgWin)} />
                  <Kpi label="Perda média" value={pct(m.avgLoss)} cls={tone(m.avgLoss)} />
                  <Kpi label="Duração mediana" value={fmtHours(m.medHours)} />
                  <Kpi label="Sequências" value={`${m.streakW} / ${m.streakL}`} sub="máx. ganhos / perdas seguidos" />
                  <Kpi label="Custos médios" value={pct(m.fees)} sub={`funding ${pct(m.funding)}`} cls={tone(m.fees)} />
                  <Kpi label="Na Bybit" value={`${m.executed}`} sub="com ordem real" />
                </div>

                <Card title="Evolução (USDT acumulado)">
                  <Curve values={m.curve} />
                </Card>

                <div className="grid lg:grid-cols-2 gap-6 mb-6">
                  <Card title="10 maiores subidas">
                    <TradeTable trades={top} compact />
                  </Card>
                  <Card title="10 maiores descidas">
                    <TradeTable trades={bottom} compact />
                  </Card>
                </div>

                <Card title="Hora de abertura (Lisboa)">
                  <HourBars buckets={byHour} />
                </Card>

                <div className="grid lg:grid-cols-2 gap-6 mb-6">
                  <Card title="Dia da semana">
                    <BucketTable buckets={byWeekday} />
                  </Card>
                  <Card title="Duração do trade">
                    <BucketTable buckets={byDuration} />
                  </Card>
                  <Card title="Long vs short">
                    <BucketTable buckets={bySide} />
                  </Card>
                  <Card title="Por mês">
                    <BucketTable buckets={byMonth} />
                  </Card>
                  {view !== 'open' && (
                    <Card title="Motivo de saída">
                      <BucketTable buckets={byExit} />
                    </Card>
                  )}
                  <Card title={`Por símbolo (${bySymbol.length})`}>
                    <div className="max-h-80 overflow-y-auto">
                      <BucketTable buckets={bySymbol} />
                    </div>
                  </Card>
                </div>

                <Card title={`Histórico completo (${sample.length})`}>
                  <div className="max-h-[32rem] overflow-y-auto">
                    <TradeTable trades={[...sample].sort((a, b) => b.openedAt.localeCompare(a.openedAt))} />
                  </div>
                </Card>
              </>
            )}
          </>
        )}
      </main>
    </div>
  );
}

function Card({ title, children }: { title: string; children: React.ReactNode }) {
  return (
    <section className="bg-white dark:bg-gray-800 rounded-xl shadow p-5 border border-gray-200 dark:border-gray-700 mb-6">
      <h2 className="text-lg font-semibold text-gray-900 dark:text-white mb-3">{title}</h2>
      {children}
    </section>
  );
}

function Kpi({ label, value, sub, cls = 'text-gray-900 dark:text-white' }: { label: string; value: string; sub?: string; cls?: string }) {
  return (
    <div className="rounded-lg bg-white dark:bg-gray-800 border border-gray-200 dark:border-gray-700 p-3">
      <div className="text-xs text-gray-500 dark:text-gray-400">{label}</div>
      <div className={`text-lg font-semibold ${cls}`}>{value}</div>
      {sub && <div className="text-xs text-gray-500 dark:text-gray-400">{sub}</div>}
    </div>
  );
}

function TradeTable({ trades, compact = false }: { trades: Trade[]; compact?: boolean }) {
  return (
    <div className="overflow-x-auto">
      <table className="w-full text-sm">
        <thead className="sticky top-0 bg-white dark:bg-gray-800">
          <tr className="text-left text-gray-500 dark:text-gray-400 border-b border-gray-200 dark:border-gray-700">
            <th className="py-1 pr-3">Abertura</th>
            <th className="py-1 pr-3">Símbolo</th>
            <th className="py-1 pr-3">Lado</th>
            {!compact && <th className="py-1 pr-3 text-right">Entrada</th>}
            {!compact && <th className="py-1 pr-3 text-right">Saída</th>}
            <th className="py-1 pr-3 text-right">Resultado</th>
            <th className="py-1 pr-3 text-right">USDT</th>
            <th className="py-1 pr-3 text-right">Duração</th>
            {!compact && <th className="py-1 pr-3">Motivo</th>}
            {!compact && <th className="py-1">Execução</th>}
          </tr>
        </thead>
        <tbody>
          {trades.map((t) => (
            <tr key={t.id} className="border-b border-gray-100 dark:border-gray-700/50">
              <td className="py-1 pr-3 whitespace-nowrap text-gray-700 dark:text-gray-300">{fmtDate(t.openedAt)}</td>
              <td className="py-1 pr-3 font-medium text-gray-900 dark:text-white">
                {t.symbol.replace(/USDT$/, '')}
                {t.status === 'OPEN' && <span className="ml-1 text-xs text-blue-600 dark:text-blue-400">aberto</span>}
              </td>
              <td className={`py-1 pr-3 ${t.direction === 'BUY' ? 'text-green-600 dark:text-green-400' : 'text-red-600 dark:text-red-400'}`}>
                {t.direction === 'BUY' ? 'Long' : 'Short'}
              </td>
              {!compact && <td className="py-1 pr-3 text-right text-gray-700 dark:text-gray-300">{fmtPrice(t.entryPrice)}</td>}
              {!compact && <td className="py-1 pr-3 text-right text-gray-700 dark:text-gray-300">{fmtPrice(t.exitPrice)}</td>}
              <td className={`py-1 pr-3 text-right ${tone(t.resultPct)}`}>{pct(t.resultPct)}</td>
              <td className={`py-1 pr-3 text-right ${tone(t.resultPct)}`}>{usd(usdtOf(t))}</td>
              <td className="py-1 pr-3 text-right text-gray-700 dark:text-gray-300">{fmtHours(t.hours)}</td>
              {!compact && <td className="py-1 pr-3 text-gray-500 dark:text-gray-400 max-w-xs truncate" title={t.exitReason ?? ''}>{t.exitReason ?? '—'}</td>}
              {!compact && <td className="py-1 text-gray-500 dark:text-gray-400">{execLabel(t.execStatus)}</td>}
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

function BucketTable({ buckets }: { buckets: Bucket[] }) {
  return (
    <table className="w-full text-sm">
      <thead>
        <tr className="text-left text-gray-500 dark:text-gray-400 border-b border-gray-200 dark:border-gray-700">
          <th className="py-1 pr-3" />
          <th className="py-1 pr-3 text-right">Trades</th>
          <th className="py-1 pr-3 text-right">Acerto</th>
          <th className="py-1 pr-3 text-right">Média</th>
          <th className="py-1 text-right">USDT</th>
        </tr>
      </thead>
      <tbody>
        {buckets.map((b) => {
          const mean = b.n ? b.sumPct / b.n : null;
          return (
            <tr key={b.label} className="border-b border-gray-100 dark:border-gray-700/50">
              <td className="py-1 pr-3 font-medium text-gray-900 dark:text-white">{b.label}</td>
              <td className="py-1 pr-3 text-right text-gray-700 dark:text-gray-300">{b.n}</td>
              <td className="py-1 pr-3 text-right text-gray-700 dark:text-gray-300">{b.n ? `${((b.wins / b.n) * 100).toFixed(0)}%` : '—'}</td>
              <td className={`py-1 pr-3 text-right ${tone(mean)}`}>{pct(mean)}</td>
              <td className={`py-1 text-right ${tone(b.usdt)}`}>{usd(b.usdt)}</td>
            </tr>
          );
        })}
      </tbody>
    </table>
  );
}

function HourBars({ buckets }: { buckets: Bucket[] }) {
  const maxN = Math.max(1, ...buckets.map((b) => b.n));
  const maxAbs = Math.max(0.01, ...buckets.map((b) => Math.abs(b.usdt)));
  return (
    <div>
      <div className="flex items-end gap-1 h-32" aria-label="Número de trades por hora de abertura">
        {buckets.map((b) => (
          <div key={b.label} className="flex-1 flex flex-col justify-end h-full" title={`${b.label}h · ${b.n} trades · ${usd(b.usdt)}`}>
            <div className="bg-blue-500/80 dark:bg-blue-400/80 rounded-t" style={{ height: `${(b.n / maxN) * 100}%`, minHeight: b.n ? 2 : 0 }} />
          </div>
        ))}
      </div>
      <div className="flex items-start gap-1 h-12 mt-1" aria-label="Resultado em USDT por hora de abertura">
        {buckets.map((b) => (
          <div key={b.label} className="flex-1 h-full">
            <div
              className={`${b.usdt >= 0 ? 'bg-green-500/80' : 'bg-red-500/80'} rounded-b`}
              style={{ height: `${(Math.abs(b.usdt) / maxAbs) * 100}%`, minHeight: b.n ? 2 : 0 }}
            />
          </div>
        ))}
      </div>
      <div className="flex gap-1 text-[10px] text-gray-500 dark:text-gray-400 mt-1">
        {buckets.map((b) => (
          <div key={b.label} className="flex-1 text-center">{b.label}</div>
        ))}
      </div>
      <p className="text-xs text-gray-500 dark:text-gray-400 mt-2">
        Azul: n.º de trades abertos a cada hora. Verde/vermelho: resultado em USDT desses trades. Passe o rato para ver os valores.
      </p>
      <div className="mt-3 max-h-64 overflow-y-auto">
        <BucketTable buckets={buckets.filter((b) => b.n > 0).map((b) => ({ ...b, label: `${b.label}h` }))} />
      </div>
    </div>
  );
}

function Curve({ values }: { values: number[] }) {
  if (values.length < 2) return <p className="text-sm text-gray-500">Poucos dados.</p>;
  const W = 800;
  const H = 180;
  const min = Math.min(0, ...values);
  const max = Math.max(0, ...values);
  const span = max - min || 1;
  const x = (i: number) => (i / (values.length - 1)) * W;
  const y = (v: number) => H - ((v - min) / span) * H;
  const d = values.map((v, i) => `${i ? 'L' : 'M'}${x(i).toFixed(1)},${y(v).toFixed(1)}`).join(' ');
  const last = values[values.length - 1];
  return (
    <div>
      <svg viewBox={`0 0 ${W} ${H}`} className="w-full h-44" preserveAspectRatio="none" role="img" aria-label="Resultado acumulado em USDT">
        <line x1={0} x2={W} y1={y(0)} y2={y(0)} stroke="currentColor" className="text-gray-300 dark:text-gray-600" strokeDasharray="4 4" />
        <path d={d} fill="none" stroke={last >= 0 ? '#16a34a' : '#dc2626'} strokeWidth={2} vectorEffect="non-scaling-stroke" />
      </svg>
      <div className="flex justify-between text-xs text-gray-500 dark:text-gray-400">
        <span>1.º trade</span>
        <span>
          máx. {usd(max)} · mín. {usd(min)} · fim <span className={tone(last)}>{usd(last)}</span>
        </span>
        <span>último</span>
      </div>
    </div>
  );
}
