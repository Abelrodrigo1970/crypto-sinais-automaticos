'use client';

import { useCallback, useEffect, useState } from 'react';
import Header from '@/components/Header';
import Disclaimer from '@/components/Disclaimer';
import { fmtDate, fmtPrice, pct, tone } from '@/lib/tradeView';

interface Position {
  id: string;
  symbol: string;
  openedAt: string;
  entryPrice: number;
  price: number;
  weightPct: number;
  left: number;
  value: number;
  navPct: number;
  resultPct: number;
  rank: number | null;
  chg30d: number | null;
  fundingPct: number;
}
interface Closed {
  id: string;
  symbol: string;
  openedAt: string;
  closedAt: string | null;
  entryPrice: number;
  exitPrice: number | null;
  weightPct: number;
  resultPct: number | null;
  pnlPct: number;
  reason: string | null;
}
interface Data {
  name: string;
  description: string;
  isActive: boolean;
  params: { topN: number; capWeight: number; rebalanceHoursUtc: number[] };
  capital: number;
  startedAt: string | null;
  nextRebalance: string;
  grossNav: number;
  nav: number;
  cash: number;
  invested: number;
  costs: number;
  funding: number;
  btc: { start: number; now: number; pct: number } | null;
  positions: Position[];
  closed: Closed[];
  trims: Array<{ symbol: string; at: string; price: number; frac: number; valuePct: number }>;
  rebalances: Array<{ at: string; in: string[]; out: string[] }>;
  updatedAt: string;
  error?: string;
}

const base = (s: string) => s.replace(/USDT$/, '');
const num = (v: number, d = 2) => v.toLocaleString('pt-PT', { minimumFractionDigits: d, maximumFractionDigits: d });

function Card({ label, value, sub, cls }: { label: string; value: string; sub?: string; cls?: string }) {
  return (
    <div className="bg-white dark:bg-gray-800 rounded-lg border border-gray-200 dark:border-gray-700 p-4">
      <div className="text-xs uppercase tracking-wide text-gray-500 dark:text-gray-400">{label}</div>
      <div className={`text-2xl font-semibold mt-1 tabular-nums ${cls ?? 'text-gray-900 dark:text-white'}`}>{value}</div>
      {sub && <div className="text-xs text-gray-500 dark:text-gray-400 mt-1">{sub}</div>}
    </div>
  );
}

export default function CarteiraBtcPage() {
  const [data, setData] = useState<Data | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);

  const load = useCallback(async () => {
    setLoading(true);
    try {
      const res = await fetch('/api/carteira-btc', { cache: 'no-store' });
      const j = await res.json();
      if (!res.ok) throw new Error(j.error || `HTTP ${res.status}`);
      setData(j);
      setError(null);
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    load();
    const t = setInterval(load, 60_000);
    return () => clearInterval(t);
  }, [load]);

  const ret = data ? data.nav - data.capital : null;
  const grossRet = data ? data.grossNav - data.capital : null;
  const maxW = data ? Math.max(data.params.capWeight * 100, ...data.positions.map((p) => p.navPct)) : 20;

  return (
    <div className="min-h-screen bg-gray-50 dark:bg-gray-900">
      <Header />
      <main className="max-w-7xl mx-auto px-4 sm:px-6 lg:px-8 py-8">
        <div className="flex flex-wrap items-baseline justify-between gap-3 mb-2">
          <h1 className="text-3xl font-bold text-gray-900 dark:text-white">Carteira Top 20 pares BTC</h1>
          <button
            onClick={load}
            disabled={loading}
            className="px-3 py-1.5 rounded-md text-sm bg-gray-200 dark:bg-gray-700 text-gray-800 dark:text-gray-200 hover:bg-gray-300 dark:hover:bg-gray-600 disabled:opacity-50"
          >
            {loading ? 'A atualizar…' : 'Atualizar'}
          </button>
        </div>
        <p className="text-sm text-gray-600 dark:text-gray-400 mb-6 max-w-3xl">
          Carteira em papel: as 20 moedas mais fortes contra o BTC em 30 dias (volume 24h ≥ 1 M$). Trocas às 00h, 08h e 16h UTC:
          só vende as que saem do top 20 e compra as que entram; nenhuma moeda acima de {data ? data.params.capWeight * 100 : 20}% (vende o excesso). Sem stop. Valores em
          % do capital inicial (100).
        </p>

        {error && <div className="mb-4 p-3 rounded bg-red-50 dark:bg-red-900/30 text-red-700 dark:text-red-300 text-sm">{error}</div>}

        {data && (
          <>
            <div className="grid grid-cols-2 lg:grid-cols-4 gap-3 mb-6">
              <Card
                label="Resultado (líquido)"
                value={pct(ret)}
                cls={tone(ret)}
                sub={`Bruto ${pct(grossRet)} · custos −${num(data.costs)} · funding ${data.funding >= 0 ? '−' : '+'}${num(Math.abs(data.funding))}`}
              />
              <Card
                label="BTC no mesmo período"
                value={data.btc ? pct(data.btc.pct) : '—'}
                cls={tone(data.btc?.pct)}
                sub={data.btc ? `${fmtPrice(data.btc.start)} → ${fmtPrice(data.btc.now)} USDT` : undefined}
              />
              <Card
                label="Valor da carteira"
                value={num(data.nav)}
                sub={`Investido ${num(data.invested)} · caixa ${num(data.cash)}`}
              />
              <Card
                label="Próxima troca"
                value={new Date(data.nextRebalance).toLocaleTimeString('pt-PT', { hour: '2-digit', minute: '2-digit', timeZone: 'Europe/Lisbon' })}
                sub={`${data.positions.length} posições · início ${data.startedAt ? fmtDate(data.startedAt) : '—'}`}
              />
            </div>

            <section className="mb-8">
              <h2 className="text-xl font-semibold text-gray-900 dark:text-white mb-3">Posições ({data.positions.length})</h2>
              <div className="overflow-x-auto bg-white dark:bg-gray-800 rounded-lg border border-gray-200 dark:border-gray-700">
                <table className="min-w-full text-sm">
                  <thead className="bg-gray-50 dark:bg-gray-900/50 text-gray-600 dark:text-gray-400">
                    <tr>
                      <th className="px-3 py-2 text-left">Moeda</th>
                      <th className="px-3 py-2 text-left w-48">Peso na carteira</th>
                      <th className="px-3 py-2 text-right">Resultado</th>
                      <th className="px-3 py-2 text-right">Entrada</th>
                      <th className="px-3 py-2 text-right">Preço</th>
                      <th className="px-3 py-2 text-right">Lugar</th>
                      <th className="px-3 py-2 text-right">30d vs BTC</th>
                      <th className="px-3 py-2 text-right">Desde</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-gray-100 dark:divide-gray-700">
                    {data.positions.map((p) => (
                      <tr key={p.id} className="text-gray-800 dark:text-gray-200">
                        <td className="px-3 py-2 font-medium">
                          <a
                            href={`https://www.tradingview.com/chart/?symbol=BYBIT:${p.symbol}.P`}
                            target="_blank"
                            rel="noreferrer"
                            className="hover:underline"
                          >
                            {base(p.symbol)}
                          </a>
                          {p.left < 0.999 && <span className="ml-1 text-xs text-amber-600 dark:text-amber-400" title="Parte vendida pelo limite de peso">cortada</span>}
                        </td>
                        <td className="px-3 py-2">
                          <div className="flex items-center gap-2">
                            <div className="flex-1 h-2 rounded bg-gray-100 dark:bg-gray-700 overflow-hidden">
                              <div
                                className={`h-2 rounded ${p.navPct > data.params.capWeight * 100 ? 'bg-amber-500' : 'bg-blue-500'}`}
                                style={{ width: `${Math.min(100, (p.navPct / maxW) * 100)}%` }}
                              />
                            </div>
                            <span className="tabular-nums w-12 text-right">{num(p.navPct, 1)}%</span>
                          </div>
                        </td>
                        <td className={`px-3 py-2 text-right tabular-nums ${tone(p.resultPct)}`}>{pct(p.resultPct)}</td>
                        <td className="px-3 py-2 text-right tabular-nums">{fmtPrice(p.entryPrice)}</td>
                        <td className="px-3 py-2 text-right tabular-nums">{fmtPrice(p.price)}</td>
                        <td className="px-3 py-2 text-right tabular-nums">{p.rank ?? '—'}</td>
                        <td className="px-3 py-2 text-right tabular-nums">{p.chg30d == null ? '—' : pct(p.chg30d, 0)}</td>
                        <td className="px-3 py-2 text-right whitespace-nowrap">{fmtDate(p.openedAt)}</td>
                      </tr>
                    ))}
                    {data.cash > 0.005 && (
                      <tr className="text-gray-500 dark:text-gray-400">
                        <td className="px-3 py-2 italic">Caixa</td>
                        <td className="px-3 py-2 tabular-nums">{num((data.cash / data.grossNav) * 100, 1)}%</td>
                        <td colSpan={6} className="px-3 py-2 text-xs">à espera de moedas novas no top 20</td>
                      </tr>
                    )}
                  </tbody>
                </table>
              </div>
              <p className="text-xs text-gray-500 dark:text-gray-400 mt-2">
                Lugar e 30d vs BTC são os da última troca. Peso a laranja = acima de {data.params.capWeight * 100}%: o excesso é vendido na
                próxima troca.
              </p>
            </section>

            <section className="mb-8">
              <h2 className="text-xl font-semibold text-gray-900 dark:text-white mb-3">Trocas</h2>
              {data.rebalances.length === 0 ? (
                <p className="text-sm text-gray-500">Ainda sem trocas.</p>
              ) : (
                <div className="space-y-2">
                  {data.rebalances.map((r) => (
                    <div key={r.at} className="bg-white dark:bg-gray-800 rounded-lg border border-gray-200 dark:border-gray-700 p-3 text-sm">
                      <div className="font-medium text-gray-900 dark:text-white mb-1">{fmtDate(r.at)}</div>
                      {r.out.length > 0 && (
                        <div className="text-red-600 dark:text-red-400">Saíram: {r.out.map(base).join(', ')}</div>
                      )}
                      {r.in.length > 0 && (
                        <div className="text-green-700 dark:text-green-400">Entraram: {r.in.map(base).join(', ')}</div>
                      )}
                      {!r.in.length && !r.out.length && <div className="text-gray-500">Sem mudanças</div>}
                    </div>
                  ))}
                </div>
              )}
              {data.trims.length > 0 && (
                <div className="mt-3 text-sm text-gray-700 dark:text-gray-300">
                  <div className="font-medium mb-1">Vendas pelo limite de {data.params.capWeight * 100}%</div>
                  {data.trims.map((t, k) => (
                    <div key={k}>
                      {fmtDate(t.at)} · {base(t.symbol)}: vendeu {num(t.frac * 100, 0)}% da posição a {fmtPrice(t.price)} ({num(t.valuePct)} do capital)
                    </div>
                  ))}
                </div>
              )}
            </section>

            <section className="mb-8">
              <h2 className="text-xl font-semibold text-gray-900 dark:text-white mb-3">Posições fechadas ({data.closed.length})</h2>
              {data.closed.length === 0 ? (
                <p className="text-sm text-gray-500">Ainda nenhuma moeda saiu do top 20.</p>
              ) : (
                <div className="overflow-x-auto bg-white dark:bg-gray-800 rounded-lg border border-gray-200 dark:border-gray-700">
                  <table className="min-w-full text-sm">
                    <thead className="bg-gray-50 dark:bg-gray-900/50 text-gray-600 dark:text-gray-400">
                      <tr>
                        <th className="px-3 py-2 text-left">Moeda</th>
                        <th className="px-3 py-2 text-right">Resultado</th>
                        <th className="px-3 py-2 text-right">Contributo</th>
                        <th className="px-3 py-2 text-right">Entrada</th>
                        <th className="px-3 py-2 text-right">Saída</th>
                        <th className="px-3 py-2 text-right">Aberta</th>
                        <th className="px-3 py-2 text-right">Fechada</th>
                      </tr>
                    </thead>
                    <tbody className="divide-y divide-gray-100 dark:divide-gray-700">
                      {data.closed.map((c) => (
                        <tr key={c.id} className="text-gray-800 dark:text-gray-200">
                          <td className="px-3 py-2 font-medium">{base(c.symbol)}</td>
                          <td className={`px-3 py-2 text-right tabular-nums ${tone(c.resultPct)}`}>{pct(c.resultPct)}</td>
                          <td className={`px-3 py-2 text-right tabular-nums ${tone(c.pnlPct)}`}>{pct(c.pnlPct)}</td>
                          <td className="px-3 py-2 text-right tabular-nums">{fmtPrice(c.entryPrice)}</td>
                          <td className="px-3 py-2 text-right tabular-nums">{fmtPrice(c.exitPrice)}</td>
                          <td className="px-3 py-2 text-right whitespace-nowrap">{fmtDate(c.openedAt)}</td>
                          <td className="px-3 py-2 text-right whitespace-nowrap">{fmtDate(c.closedAt)}</td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                  <p className="text-xs text-gray-500 dark:text-gray-400 px-3 py-2">Contributo = resultado × peso, em % do capital inicial (antes de custos).</p>
                </div>
              )}
            </section>

            <p className="text-xs text-gray-500 dark:text-gray-400">
              Custos estimados: comissão 0,055% + deslize 0,05% por lado em cada compra e venda (incluindo a venda futura das posições
              abertas) e funding real da Bybit. Atualizado {fmtDate(data.updatedAt)}; atualiza sozinho a cada minuto.
            </p>
          </>
        )}
        <Disclaimer />
      </main>
    </div>
  );
}
