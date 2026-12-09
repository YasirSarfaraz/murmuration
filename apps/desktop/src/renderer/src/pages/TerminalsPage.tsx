import { useState } from 'react';
import { Plus, SquareTerminal, X } from 'lucide-react';
import { Badge, Button, EmptyState, Select } from '../components/ui';
import { XTermView } from '../features/terminal/XTermView';
import { cn } from '../lib/format';
import { rpc } from '../lib/rpc';
import { act, useApp } from '../store/app';

export function TerminalsPage() {
  const terminals = useApp((s) => s.terminals);
  const settings = useApp((s) => s.settings);
  const projects = useApp((s) => s.projects);
  const activeProjectId = useApp((s) => s.activeProjectId);
  const activeTerminalId = useApp((s) => s.activeTerminalId);
  const [profile, setProfile] = useState('');
  const current = terminals.find((t) => t.id === activeTerminalId) ?? terminals[terminals.length - 1];
  const open = async () => {
    const project = projects.find((p) => p.id === activeProjectId);
    const t = await act(() => rpc('terminals.create', { profileId: profile || undefined, cwd: project?.path }));
    if (t) useApp.getState().setActiveTerminal(t.id);
  };
  return (
    <div className="flex min-h-0 flex-1">
      <aside className="flex w-[260px] shrink-0 flex-col border-r border-border">
        <div className="space-y-2 border-b border-border p-3">
          <Select aria-label="Shell for new terminals" className="w-full" value={profile} onChange={(e) => setProfile(e.target.value)}>
            <option value="">Default shell</option>
            {settings?.terminalProfiles.map((t) => (
              <option key={t.id} value={t.id}>
                {t.name}
              </option>
            ))}
          </Select>
          <Button variant="primary" className="w-full" icon={<Plus className="size-3.5" />} onClick={() => void open()}>
            New terminal
          </Button>
        </div>
        <ul className="min-h-0 flex-1 overflow-y-auto p-2">
          {terminals.map((t) => (
            <li key={t.id}>
              <button
                className={cn('flex w-full items-center gap-2 rounded-lg px-2 py-1.5 text-left text-[12.5px] hover:bg-panel-2', current?.id === t.id && 'bg-panel-2')}
                onClick={() => useApp.getState().setActiveTerminal(t.id)}
              >
                <SquareTerminal className="size-3.5 text-faint" />
                <span className="min-w-0 flex-1 truncate">{t.title}</span>
                {t.purpose !== 'shell' && <Badge tone="info">{t.purpose}</Badge>}
                {t.status === 'exited' && <Badge>exit {t.exitCode ?? '?'}</Badge>}
                <X
                  className="size-3.5 text-faint hover:text-danger"
                  onClick={(e) => {
                    e.stopPropagation();
                    void act(() => rpc('terminals.kill', { terminalId: t.id })).then(() => useApp.setState((s) => ({ terminals: s.terminals.filter((x) => x.id !== t.id) })));
                  }}
                />
              </button>
            </li>
          ))}
        </ul>
      </aside>
      <div className="min-w-0 flex-1">
        {current ? (
          <XTermView key={current.id} terminalId={current.id} />
        ) : (
          <EmptyState icon={<SquareTerminal className="size-8" />} title="No terminals">
            Open PowerShell, Command Prompt, Git Bash or WSL in the current project. Provider sign-in flows also appear here.
          </EmptyState>
        )}
      </div>
    </div>
  );
}
