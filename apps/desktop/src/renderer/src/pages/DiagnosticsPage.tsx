import { useEffect, useState } from 'react';
import { RefreshCw } from 'lucide-react';
import type { AuditEntry, DiagnosticsInfo } from '@alien/shared';
import { Badge, Button, Card, SectionTitle, Spinner } from '../components/ui';
import { bytes, timeAgo } from '../lib/format';
import { rpc } from '../lib/rpc';
import { act } from '../store/app';

export function DiagnosticsPage() {
  const [diag, setDiag] = useState<DiagnosticsInfo>();
  const [audit, setAudit] = useState<AuditEntry[]>([]);
  const [loading, setLoading] = useState(false);
  const load = async () => {
    setLoading(true);
    const [d, a] = await Promise.all([act(() => rpc('diagnostics.get', {})), act(() => rpc('audit.list', { limit: 150 }))]);
    setDiag(d);
    setAudit(a ?? []);
    setLoading(false);
  };
  useEffect(() => {
    void load();
    const t = setInterval(() => void load(), 15_000);
    return () => clearInterval(t);
  }, []);
  if (!diag) return <div className="flex flex-1 items-center justify-center"><Spinner /></div>;
  return (
    <div className="flex-1 overflow-y-auto">
      <div className="mx-auto max-w-6xl px-6 py-6">
        <div className="mb-5 flex items-center justify-between">
          <h1 className="text-[20px] font-semibold">Diagnostics</h1>
          <Button icon={<RefreshCw className="size-3.5" />} loading={loading} onClick={() => void load()}>
            Refresh
          </Button>
        </div>
        <div className="grid grid-cols-1 gap-4 lg:grid-cols-3">
          <Card className="p-4">
            <SectionTitle>Engine</SectionTitle>
            <dl className="grid grid-cols-[120px_1fr] gap-y-1 text-[12.5px]">
              <dt className="text-muted">Version</dt>
              <dd>{diag.engine.version}</dd>
              <dt className="text-muted">Process</dt>
              <dd>pid {diag.engine.pid}</dd>
              <dt className="text-muted">Uptime</dt>
              <dd>{Math.round(diag.engine.uptimeSec / 60)} min</dd>
              <dt className="text-muted">Database</dt>
              <dd>{bytes(diag.engine.dbSizeBytes)}</dd>
              <dt className="text-muted">Active turns</dt>
              <dd>{diag.activeRuns}</dd>
              <dt className="text-muted">Pending approvals</dt>
              <dd>{diag.pendingApprovals}</dd>
              <dt className="text-muted">Secret storage</dt>
              <dd className={diag.credentialStore === 'memory' ? 'text-warn' : undefined}>
                {diag.credentialStore === 'windows-credential-manager' ? 'Windows Credential Manager' : 'Memory only (Credential Manager unavailable)'}
              </dd>
              <dt className="text-muted">Terminals</dt>
              <dd>{diag.terminals}</dd>
              <dt className="text-muted">MCP endpoint</dt>
              <dd className="truncate font-mono text-[11.5px]">{diag.engine.mcpUrl}</dd>
              <dt className="text-muted">Data</dt>
              <dd className="truncate font-mono text-[11.5px]" title={diag.engine.dataDir}>
                {diag.engine.dataDir}
              </dd>
            </dl>
          </Card>
          <Card className="p-4">
            <SectionTitle>Providers</SectionTitle>
            <ul className="space-y-1.5 text-[12.5px]">
              {diag.providers.map((p) => (
                <li key={p.id} className="flex items-center gap-2">
                  <span className="w-24 font-medium">{p.id}</span>
                  <Badge tone={p.install === 'installed' ? 'accent' : 'neutral'}>{p.install}</Badge>
                  <Badge tone={p.auth === 'authenticated' ? 'accent' : p.auth === 'unauthenticated' ? 'warn' : 'neutral'}>{p.auth}</Badge>
                </li>
              ))}
            </ul>
          </Card>
          <Card className="p-4">
            <SectionTitle>Recent warnings & errors</SectionTitle>
            {diag.recentErrors.length === 0 ? (
              <p className="text-[12.5px] text-muted">None.</p>
            ) : (
              <ul className="max-h-72 space-y-1 overflow-y-auto text-[12px]">
                {diag.recentErrors.map((e, i) => (
                  <li key={i}>
                    <span className="text-faint">{timeAgo(e.time)}</span> <span className="text-muted">[{e.component}]</span> <span className="selectable">{e.message}</span>
                  </li>
                ))}
              </ul>
            )}
          </Card>
          <Card className="p-4 lg:col-span-3">
            <SectionTitle>Audit log</SectionTitle>
            <div className="max-h-[420px] overflow-y-auto">
              <table className="w-full text-[12px]">
                <thead className="text-left text-faint">
                  <tr>
                    <th className="py-1 font-medium">When</th>
                    <th className="font-medium">Actor</th>
                    <th className="font-medium">Action</th>
                    <th className="font-medium">Target</th>
                  </tr>
                </thead>
                <tbody>
                  {audit.map((a) => (
                    <tr key={a.id} className="border-t border-border">
                      <td className="py-1 pr-3 whitespace-nowrap text-faint">{timeAgo(a.time)}</td>
                      <td className="pr-3">{a.actor}</td>
                      <td className="pr-3 font-mono text-[11.5px]">{a.action}</td>
                      <td className="selectable max-w-[480px] truncate text-muted" title={a.target}>
                        {a.target}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          </Card>
        </div>
      </div>
    </div>
  );
}
