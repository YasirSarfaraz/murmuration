import { useEffect, useMemo, useState } from 'react';
import { ChartColumn } from 'lucide-react';
import type { UsageSummary } from '@alien/shared';
import { BentoLabel, QuotaBar, Roll } from '../components/bento';
import { cn, resetIn } from '../lib/format';
import { rpc } from '../lib/rpc';
import { act, useApp } from '../store/app';

/**
 * Usage insights from recorded agent turns: per provider and account, per day, per session. Only what the CLIs
 * report is shown (tokens and cost appear when a provider includes them); quota windows come from the providers.
 */
/** Agent time: seconds under a minute (a fast turn is not "0 min"), minutes under an hour, then hours. */
const fmtMinutes = (m: number) =>
  m === 0 ? '0 min' : m < 1 / 60 ? '<1 s' : m < 1 ? `${Math.round(m * 60)} s` : m < 60 ? `${Math.round(m)} min` : `${(m / 60).toFixed(m < 600 ? 1 : 0)} h`;
const fmtTokens = (n: number) => (n >= 1_000_000 ? `${(n / 1_000_000).toFixed(1)}M` : n >= 1000 ? `${Math.round(n / 1000)}k` : String(n));

export function UsagePage() {
  const providers = useApp((s) => s.providers);
  const [days, setDays] = useState<7 | 30>(7);
  const [summary, setSummary] = useState<UsageSummary>();

  useEffect(() => {
    setSummary(undefined);
    void act(() => rpc('stats.usage', { days })).then((s) => s && setSummary(s));
  }, [days]);

  const rows = useMemo(
    () =>
      Object.entries(summary?.byProvider ?? {})
        .map(([id, v]) => ({ id, info: providers.find((p) => p.id === id), ...v }))
        .sort((a, b) => b.minutes - a.minutes || b.turns - a.turns),
    [summary, providers],
  );
  const totals = rows.reduce((t, r) => ({ turns: t.turns + r.turns, minutes: t.minutes + r.minutes, failed: t.failed + r.failed, tokens: t.tokens + r.inputTokens + r.outputTokens }), { turns: 0, minutes: 0, failed: 0, tokens: 0 });
  // Bars are relative to the busiest day (exact values are in each bar's tooltip).
  const maxDay = Math.max(1e-6, ...(summary?.byDay ?? []).map((d) => d.minutes));
  const withQuota = providers.filter((p) => p.config.enabled && p.usage && p.usage.windows.length > 0);

  return (
    <div className="flex-1 overflow-y-auto" data-testid="usage-page">
      <div className="mx-auto max-w-[1180px] space-y-[10px] px-6 py-6">
        <div className="flex items-end gap-4">
          <div>
            <h1 className="text-[20px] font-semibold">Usage</h1>
            <p className="mt-1 max-w-2xl text-[13px] text-muted">Agent turns recorded by Murmuration, per provider and account. Token counts and costs appear only when the CLI reports them; subscription plans are not billed per token.</p>
          </div>
          <div className="relative ml-auto flex h-8 rounded-[10px] bg-track/70 p-[3px]" role="tablist" aria-label="Period">
            <div
              className="absolute top-[3px] bottom-[3px] w-[calc((100%-6px)/2)] rounded-[8px] bg-panel shadow-[0_1px_2px_rgba(0,0,0,.08),0_3px_8px_rgba(0,0,0,.06)] transition-[left] duration-[240ms] ease-[var(--ease-out)]"
              style={{ left: days === 7 ? 3 : 'calc(3px + (100% - 6px) / 2)' }}
            />
            {([7, 30] as const).map((d) => (
              <button key={d} role="tab" aria-selected={days === d} onClick={() => setDays(d)} className={cn('relative w-24 text-[12px] transition-colors duration-150', days === d ? 'font-semibold text-fg' : 'text-muted')}>
                {d} days
              </button>
            ))}
          </div>
        </div>

        <div className="grid grid-cols-12 gap-[10px]">
          <section className="tray-dark col-span-4 p-5">
            <div className="text-[12px] font-medium opacity-75">Agent time, last {days} days</div>
            <div className="numeral mt-2 text-[40px] leading-none font-semibold">{summary ? <Roll value={fmtMinutes(totals.minutes)} /> : '—'}</div>
            <div className="mt-3 grid grid-cols-3 gap-2 text-[12px]">
              <div>
                <div className="numeral text-[18px] font-semibold">{summary ? <Roll value={totals.turns} /> : '—'}</div>
                <div className="opacity-60">turns</div>
              </div>
              <div>
                <div className="numeral text-[18px] font-semibold">{summary ? fmtTokens(totals.tokens) : '—'}</div>
                <div className="opacity-60">tokens reported</div>
              </div>
              <div>
                <div className="numeral text-[18px] font-semibold">{summary ? <Roll value={totals.failed} /> : '—'}</div>
                <div className="opacity-60">failed</div>
              </div>
            </div>
          </section>
          <section className="tray-white col-span-8 flex flex-col p-4" aria-label="Agent time per day">
            <BentoLabel>Agent time per day</BentoLabel>
            {!summary ? (
              <div className="skeleton mt-3 h-[120px]" role="status" aria-label="Loading" />
            ) : (
              <div className="mt-3 flex h-[120px] items-end gap-[3px]">
                {summary.byDay.map((d) => (
                  <div key={d.day} className="group relative flex h-full flex-1 flex-col justify-end" title={`${d.day}: ${fmtMinutes(d.minutes)}, ${d.turns} turns`}>
                    <div className={cn('rounded-[3px] transition-[height] duration-[400ms] ease-[var(--ease-out)]', d.minutes > 0 ? 'bg-accent' : 'bg-track')} style={{ height: `${Math.max(3, (d.minutes / maxDay) * 100)}%` }} />
                  </div>
                ))}
              </div>
            )}
            {summary && (
              <div className="mt-1.5 flex justify-between text-[10.5px] text-faint">
                <span>{summary.byDay[0]?.day.slice(5)}</span>
                <span>today</span>
              </div>
            )}
          </section>
        </div>

        <div className="grid grid-cols-12 gap-[10px]">
          <section className="tray col-span-8 p-4" aria-label="Per provider and account">
            <BentoLabel className="mb-3">Per provider and account</BentoLabel>
            {!summary ? (
              <div className="space-y-2">
                {[0, 1].map((i) => (
                  <div key={i} className="skeleton h-14" />
                ))}
              </div>
            ) : rows.length === 0 ? (
              <div className="card p-4 text-[12px] text-muted">No agent turns in this period yet.</div>
            ) : (
              <table className="w-full border-separate border-spacing-y-1.5 text-[12.5px]">
                <thead>
                  <tr className="text-left text-[11px] text-faint">
                    <th className="px-3 font-medium">Agent</th>
                    <th className="px-3 text-right font-medium">Turns</th>
                    <th className="px-3 text-right font-medium">Time</th>
                    <th className="px-3 text-right font-medium">Tokens in / out</th>
                    <th className="px-3 text-right font-medium">Cost reported</th>
                    <th className="px-3 text-right font-medium">Failed</th>
                  </tr>
                </thead>
                <tbody>
                  {rows.map((r) => (
                    <tr key={r.id} className="card">
                      <td className="rounded-l-[12px] px-3 py-2.5">
                        <span className="flex items-center gap-2 font-medium">
                          <span className="size-2 rounded-full" style={{ background: r.info?.color ?? 'var(--fg-faint)' }} />
                          {r.info?.displayName ?? r.id}
                        </span>
                      </td>
                      <td className="numeral px-3 text-right">{r.turns}</td>
                      <td className="numeral px-3 text-right">{fmtMinutes(r.minutes)}</td>
                      <td className="numeral px-3 text-right">{r.inputTokens || r.outputTokens ? `${fmtTokens(r.inputTokens)} / ${fmtTokens(r.outputTokens)}` : <span className="text-faint">not reported</span>}</td>
                      <td className="numeral px-3 text-right">{r.costReported ? `$${r.costUsd.toFixed(2)}` : <span className="text-faint">—</span>}</td>
                      <td className={cn('numeral rounded-r-[12px] px-3 text-right', r.failed ? 'text-danger' : 'text-faint')}>{r.failed}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            )}
          </section>
          <section className="tray col-span-4 p-4" aria-label="Quota now">
            <BentoLabel className="mb-3">Quota now</BentoLabel>
            <div className="space-y-3.5">
              {withQuota.length === 0 && <div className="text-[12px] text-muted">No provider has reported a quota window yet.</div>}
              {withQuota.flatMap((p) =>
                p.usage!.windows.slice(0, 2).map((w) => (
                  <QuotaBar
                    key={`${p.id}-${w.label}`}
                    label={
                      <span className="flex items-center gap-1.5">
                        <span className="size-2 rounded-full" style={{ background: p.color }} />
                        {p.displayName}
                        <span className="text-faint">· {w.label}</span>
                      </span>
                    }
                    percent={w.usedPercent}
                    hint={resetIn(w.resetsAt)}
                  />
                )),
              )}
            </div>
          </section>
        </div>

        <section className="tray p-4" aria-label="Busiest sessions">
          <BentoLabel className="mb-3">Busiest sessions</BentoLabel>
          {summary && summary.topSessions.length === 0 ? (
            <div className="card flex items-center gap-2 p-4 text-[12px] text-muted">
              <ChartColumn className="size-4" /> Sessions appear here once agents have worked in them.
            </div>
          ) : (
            <div className="grid grid-cols-4 gap-2">
              {(summary?.topSessions ?? []).map((s) => (
                <button key={s.sessionId} onClick={() => useApp.getState().openSession(s.sessionId)} className="card px-3 py-2.5 text-left transition-transform duration-[160ms] ease-[var(--ease-out)] active:scale-[0.97]">
                  <div className="truncate text-[12.5px] font-medium">{s.title}</div>
                  <div className="text-[11px] text-faint">
                    {fmtMinutes(s.minutes)} · {s.turns} turns
                  </div>
                </button>
              ))}
            </div>
          )}
        </section>
      </div>
    </div>
  );
}
