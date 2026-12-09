import { lazy, Suspense, useEffect } from 'react';
import { Group, Panel, Separator } from 'react-resizable-panels';
import { Spinner } from './components/ui';
import { AddProjectDialog } from './features/dialogs/AddProjectDialog';
import { NewSessionDialog } from './features/dialogs/NewSessionDialog';
import { SessionPage } from './features/session/SessionPage';
import { BottomPanel, NavRail, Notices, Sidebar, TitleBar } from './layout/Shell';
import { AgentsPage } from './pages/AgentsPage';
import { DashboardPage } from './pages/DashboardPage';
import { DiagnosticsPage } from './pages/DiagnosticsPage';
import { ReviewPage } from './pages/ReviewPage';
import { SettingsPage } from './pages/SettingsPage';
import { TerminalsPage } from './pages/TerminalsPage';
import { useApp } from './store/app';

const WorkflowsPage = lazy(() => import('./pages/WorkflowsPage').then((m) => ({ default: m.WorkflowsPage })));
const ToolsPage = lazy(() => import('./pages/ToolsPage').then((m) => ({ default: m.ToolsPage })));
const UsagePage = lazy(() => import('./pages/UsagePage').then((m) => ({ default: m.UsagePage })));

function Page() {
  const page = useApp((s) => s.page);
  switch (page) {
    case 'dashboard':
      return <DashboardPage />;
    case 'session':
      return <SessionPage />;
    case 'agents':
      return <AgentsPage />;
    case 'review':
      return <ReviewPage />;
    case 'workflows':
      return <WorkflowsPage />;
    case 'tools':
      return <ToolsPage />;
    case 'usage':
      return <UsagePage />;
    case 'terminals':
      return <TerminalsPage />;
    case 'settings':
      return <SettingsPage />;
    case 'diagnostics':
      return <DiagnosticsPage />;
    default:
      return <DashboardPage />;
  }
}

export function App() {
  const bottomOpen = useApp((s) => s.bottomOpen);
  const page = useApp((s) => s.page);
  const connection = useApp((s) => s.connection);
  const info = useApp((s) => s.info);

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.ctrlKey && e.key.toLowerCase() === 'n') {
        e.preventDefault();
        useApp.getState().setNewSessionOpen(true);
      } else if (e.ctrlKey && e.key === '`') {
        e.preventDefault();
        useApp.getState().setBottom(!useApp.getState().bottomOpen, 'terminals');
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, []);

  return (
    <div className="flex h-full flex-col">
      <TitleBar />
      <div className="flex min-h-0 flex-1">
        <NavRail />
        {/* The workflow builder has its own list and needs the width for its canvas. */}
        {page !== 'workflows' && <Sidebar />}
        <main className="flex min-w-0 flex-1 flex-col">
          {!info && connection !== 'connected' ? (
            <div className="flex flex-1 flex-col items-center justify-center gap-3 text-[13px] text-muted">
              <Spinner className="size-6" />
              Starting the Murmuration engine…
            </div>
          ) : (
            <Group orientation="vertical" className="min-h-0 flex-1">
              <Panel id="main" minSize="30%" className="flex min-h-0 flex-col">
                <Suspense fallback={<div className="flex flex-1 items-center justify-center"><Spinner /></div>}>
                  <Page />
                </Suspense>
              </Panel>
              {bottomOpen && (
                <>
                  <Separator className="h-[3px] bg-border transition-colors hover:bg-accent/60" />
                  <Panel id="bottom" defaultSize="32%" minSize="12%">
                    <BottomPanel />
                  </Panel>
                </>
              )}
            </Group>
          )}
        </main>
      </div>
      <NewSessionDialog />
      <AddProjectDialog />
      <Notices />
    </div>
  );
}
