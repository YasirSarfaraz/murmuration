import '@xyflow/react/dist/style.css';
import { useCallback, useEffect, useMemo, useState } from 'react';
import {
  addEdge,
  Background,
  BackgroundVariant,
  Controls,
  Handle,
  Position,
  ReactFlow,
  ReactFlowProvider,
  useEdgesState,
  useNodesState,
  type Connection,
  type Edge,
  type EdgeChangeset,
  type Node,
  type NodeChangeset,
  type NodeProps,
} from '@xyflow/react';
import { Copy, Lock, MessagesSquare, Plus, Save, Trash2, Workflow } from 'lucide-react';
import type { WorkflowDefinition } from '@alien/shared';
import { Badge, Button, Field, Input, Select, Switch, Textarea } from '../components/ui';
import { BentoLabel } from '../components/bento';
import { cn } from '../lib/format';
import { rpc } from '../lib/rpc';
import { act, useApp } from '../store/app';

/**
 * Workflow builder: steps are nodes, dependencies are edges (A → B means B starts after A). Built-in workflows are
 * read-only templates; duplicate one to edit it. The engine validates and runs what is saved here.
 */

type StepData = { title: string; assignee: string; prompt: string; writeAccess: boolean; worktree: boolean; verification: string[] };
type StepNode = Node<StepData, 'step'>;

const ASSIGNEES: { value: string; label: string }[] = [
  { value: '@lead', label: 'Lead (primary agent)' },
  { value: '@reviewer', label: 'Reviewer' },
  { value: '@judge', label: 'Judge' },
  { value: '@others', label: 'Every agent except the lead' },
  { value: '@all', label: 'Every agent' },
];

const NODE_W = 230;
const NODE_H = 80;

const assigneeLabel = (a: string) => ASSIGNEES.find((x) => x.value === a)?.label.replace(' (primary agent)', '') ?? `@${a}`;

function toFlow(wf: WorkflowDefinition): { nodes: StepNode[]; edges: Edge[] } {
  return {
    nodes: wf.steps.map((s, i) => ({
      id: s.id,
      type: 'step' as const,
      // Known size up front, so the initial fit includes whole nodes (they are measured only after the first paint).
      initialWidth: NODE_W,
      initialHeight: NODE_H,
      position: s.position ?? { x: i * 290, y: 80 },
      data: { title: s.title, assignee: s.assignee, prompt: s.prompt, writeAccess: s.writeAccess, worktree: s.worktree, verification: s.verification ?? [] },
    })),
    edges: wf.steps.flatMap((s) => s.dependsOn.map((d) => ({ id: `${d}->${s.id}`, source: d, target: s.id }))),
  };
}

function fromFlow(base: WorkflowDefinition, nodes: StepNode[], edges: Edge[]): WorkflowDefinition {
  return {
    ...base,
    steps: nodes.map((n) => ({
      id: n.id,
      title: n.data.title,
      assignee: n.data.assignee,
      prompt: n.data.prompt,
      writeAccess: n.data.writeAccess,
      worktree: n.data.writeAccess && n.data.worktree,
      verification: n.data.verification.map((v) => v.trim()).filter(Boolean),
      dependsOn: edges.filter((e) => e.target === n.id).map((e) => e.source),
      position: { x: Math.round(n.position.x), y: Math.round(n.position.y) },
    })),
  };
}

/** Adding source → target closes a cycle when target already reaches source. */
function createsCycle(edges: Edge[], source: string, target: string): boolean {
  if (source === target) return true;
  const out = new Map<string, string[]>();
  for (const e of edges) out.set(e.source, [...(out.get(e.source) ?? []), e.target]);
  const stack = [target];
  const seen = new Set<string>();
  while (stack.length) {
    const n = stack.pop()!;
    if (n === source) return true;
    if (seen.has(n)) continue;
    seen.add(n);
    stack.push(...(out.get(n) ?? []));
  }
  return false;
}

function StepNodeView({ id, data, selected }: NodeProps<StepNode>) {
  return (
    <div
      className={cn(
        'w-[230px] rounded-[14px] border bg-panel px-3 py-2.5 shadow-[var(--shadow-card)] transition-[box-shadow,border-color] duration-300 ease-[var(--ease-soft)]',
        selected ? 'border-accent shadow-[0_0_0_3px_var(--ring)]' : 'border-border',
      )}
    >
      <Handle type="target" position={Position.Left} />
      <div className="font-mono text-[10.5px] text-faint">{id}</div>
      <div className="truncate text-[13px] font-semibold">{data.title || 'Untitled step'}</div>
      <div className="mt-1.5 flex flex-wrap items-center gap-1">
        <Badge tone="accent">{assigneeLabel(data.assignee)}</Badge>
        {data.writeAccess && <Badge tone="warn">writes</Badge>}
        {data.writeAccess && data.worktree && <Badge tone="info">worktree</Badge>}
        {data.verification.length > 0 && <Badge tone="success">verify</Badge>}
      </div>
      <Handle type="source" position={Position.Right} />
    </div>
  );
}

const nodeTypes = { step: StepNodeView };

const EMPTY: WorkflowDefinition = { id: '', name: '', description: '', builtin: false, steps: [], createdAt: '', updatedAt: '' };

export function WorkflowsPage() {
  return (
    <ReactFlowProvider>
      <Builder />
    </ReactFlowProvider>
  );
}

function Builder() {
  const [workflows, setWorkflows] = useState<WorkflowDefinition[]>([]);
  const [current, setCurrent] = useState<WorkflowDefinition>(EMPTY);
  const [nodes, setNodes, onNodesChangeBase] = useNodesState<StepNode>([]);
  const [edges, setEdges, onEdgesChangeBase] = useEdgesState<Edge>([]);
  const [selectedId, setSelectedId] = useState<string>();
  const [dirty, setDirty] = useState(false);
  const [saving, setSaving] = useState(false);
  /** Bumped per opened workflow: remounting the canvas lets React Flow fit the view after it has measured the nodes. */
  const [viewKey, setViewKey] = useState(0);
  const readOnly = current.builtin;

  const openWorkflow = useCallback(
    (wf: WorkflowDefinition, markDirty = false) => {
      const flow = toFlow(wf);
      setCurrent(wf);
      setNodes(flow.nodes);
      setEdges(flow.edges);
      setSelectedId(undefined);
      setDirty(markDirty);
      setViewKey((k) => k + 1);
    },
    [setEdges, setNodes],
  );

  const load = useCallback(
    async (selectId?: string) => {
      const list = await act(() => rpc('workflows.list', {}));
      if (!list) return;
      setWorkflows(list);
      const pick = list.find((w) => w.id === selectId) ?? list[0];
      if (pick) openWorkflow(pick);
    },
    [openWorkflow],
  );

  useEffect(() => {
    void load();
  }, [load]);

  const confirmDiscard = async () =>
    !dirty || (await window.alien.confirm({ title: 'Discard changes?', message: 'This workflow has unsaved changes.', confirmLabel: 'Discard', danger: true }));

  // React Flow 13 hands over a changeset; templates only accept selection and measurement changes.
  const onNodesChange = useCallback(
    (changes: NodeChangeset<StepNode>) => {
      const list = changes.toArray();
      if (readOnly) for (const c of list) if (c.type !== 'select' && c.type !== 'dimensions') changes.remove(c);
      onNodesChangeBase(changes);
      if (!readOnly && list.some((c) => c.type === 'position' || c.type === 'remove')) setDirty(true);
      if (list.some((c) => c.type === 'remove' && c.id === selectedId)) setSelectedId(undefined);
    },
    [onNodesChangeBase, readOnly, selectedId],
  );

  const onEdgesChange = useCallback(
    (changes: EdgeChangeset<Edge>) => {
      const list = changes.toArray();
      if (readOnly) for (const c of list) if (c.type !== 'select') changes.remove(c);
      onEdgesChangeBase(changes);
      if (!readOnly && list.some((c) => c.type === 'remove')) setDirty(true);
    },
    [onEdgesChangeBase, readOnly],
  );

  const isValidConnection = useCallback(
    (c: Connection | Edge) => !readOnly && !!c.source && !!c.target && !edges.some((e) => e.source === c.source && e.target === c.target) && !createsCycle(edges, c.source, c.target),
    [edges, readOnly],
  );

  const onConnect = useCallback(
    (c: Connection) => {
      setEdges((eds) => addEdge({ ...c, id: `${c.source}->${c.target}` }, eds));
      setDirty(true);
    },
    [setEdges],
  );

  const selected = nodes.find((n) => n.id === selectedId);

  const updateStep = (id: string, patch: Partial<StepData>) => {
    setNodes((ns) => ns.map((n) => (n.id === id ? { ...n, data: { ...n.data, ...patch } } : n)));
    setDirty(true);
  };

  const renameStep = (from: string, raw: string) => {
    const to = raw.toLowerCase().replace(/[^a-z0-9-]/g, '-').replace(/-+/g, '-').slice(0, 40);
    if (!to || to === from || nodes.some((n) => n.id === to)) return;
    const ref = new RegExp(`\\{\\{steps\\.${from.replace(/[-]/g, '\\-')}\\.`, 'g');
    setNodes((ns) => ns.map((n) => ({ ...n, id: n.id === from ? to : n.id, data: { ...n.data, prompt: n.data.prompt.replace(ref, `{{steps.${to}.`) } })));
    setEdges((es) => es.map((e) => ({ ...e, id: `${e.source === from ? to : e.source}->${e.target === from ? to : e.target}`, source: e.source === from ? to : e.source, target: e.target === from ? to : e.target })));
    setSelectedId(to);
    setDirty(true);
  };

  const addStep = () => {
    const ids = new Set(nodes.map((n) => n.id));
    let k = nodes.length + 1;
    while (ids.has(`step-${k}`)) k++;
    const id = `step-${k}`;
    const right = nodes.reduce((m, n) => (n.position.x > m.x ? n.position : m), { x: -290, y: 80 });
    setNodes((ns) => [
      ...ns.map((n) => ({ ...n, selected: false })),
      { id, type: 'step' as const, initialWidth: NODE_W, initialHeight: NODE_H, position: { x: right.x + 290, y: right.y }, selected: true, data: { title: 'New step', assignee: '@lead', prompt: '{{goal}}\n\n{{deps}}', writeAccess: false, worktree: false, verification: [] } },
    ]);
    setSelectedId(id);
    setDirty(true);
  };

  const removeStep = (id: string) => {
    setNodes((ns) => ns.filter((n) => n.id !== id));
    setEdges((es) => es.filter((e) => e.source !== id && e.target !== id));
    setSelectedId(undefined);
    setDirty(true);
  };

  const newWorkflow = async () => {
    if (!(await confirmDiscard())) return;
    openWorkflow(
      {
        ...EMPTY,
        name: 'Untitled workflow',
        steps: [{ id: 'step-1', title: 'Do the task', assignee: '@lead', prompt: '{{goal}}', dependsOn: [], worktree: false, writeAccess: true, position: { x: 0, y: 80 } }],
      },
      true,
    );
  };

  const duplicate = () => openWorkflow({ ...fromFlow(current, nodes, edges), id: '', name: `${current.name} (copy)`, builtin: false }, true);

  const save = async () => {
    setSaving(true);
    const saved = await act(() => rpc('workflows.save', { workflow: fromFlow(current, nodes, edges) }), 'Workflow saved');
    setSaving(false);
    if (saved) {
      setDirty(false);
      await load(saved.id);
    }
  };

  const remove = async () => {
    if (!current.id || readOnly) return;
    const ok = await window.alien.confirm({ title: 'Delete workflow?', message: `Delete “${current.name}”?`, detail: 'Sessions that use it will need another workflow.', confirmLabel: 'Delete', danger: true });
    if (!ok) return;
    const res = await act(() => rpc('workflows.delete', { workflowId: current.id }), 'Workflow deleted');
    if (res) await load();
  };

  const builtins = useMemo(() => workflows.filter((w) => w.builtin), [workflows]);
  const mine = useMemo(() => workflows.filter((w) => !w.builtin), [workflows]);

  const ListItem = ({ wf }: { wf: WorkflowDefinition }) => (
    <button
      onClick={() => void confirmDiscard().then((ok) => ok && openWorkflow(wf))}
      className={cn(
        'w-full rounded-[12px] px-3 py-2 text-left transition-[background-color,transform] duration-[160ms] ease-[var(--ease-out)] active:scale-[0.97]',
        current.id === wf.id ? 'card' : 'hover:bg-panel/60',
      )}
    >
      <div className="flex items-center gap-1.5 text-[12.5px] font-medium">
        <span className="min-w-0 flex-1 truncate">{wf.name}</span>
        {wf.builtin && <Lock className="size-3 shrink-0 text-faint" />}
      </div>
      <div className="text-[11px] text-faint">{wf.steps.length} steps</div>
    </button>
  );

  return (
    <div className="flex min-h-0 flex-1 gap-[10px] p-[10px]" data-testid="workflows-page">
      <aside className="tray flex w-[250px] shrink-0 flex-col p-3">
        <div className="mb-2 flex items-center px-1">
          <h1 className="text-[15px] font-semibold">Workflows</h1>
          <Button size="xs" variant="subtle" className="ml-auto" onClick={() => void newWorkflow()}>
            <Plus className="size-3.5" /> New
          </Button>
        </div>
        <div className="min-h-0 flex-1 space-y-3 overflow-y-auto">
          <div>
            <BentoLabel className="mb-1 px-1">Templates</BentoLabel>
            <div className="space-y-1">{builtins.map((w) => <ListItem key={w.id} wf={w} />)}</div>
          </div>
          <div>
            <BentoLabel className="mb-1 px-1">Yours</BentoLabel>
            {mine.length === 0 ? <div className="px-1 text-[11.5px] text-faint">Duplicate a template or start a new one.</div> : <div className="space-y-1">{mine.map((w) => <ListItem key={w.id} wf={w} />)}</div>}
          </div>
        </div>
      </aside>

      <section className="tray-white wf-canvas relative flex min-w-0 flex-1 flex-col overflow-hidden">
        <header className="flex items-center gap-2 border-b border-border px-4 py-2.5">
          <Workflow className="size-4 text-accent" />
          {readOnly ? (
            <span className="truncate text-[14px] font-semibold">{current.name}</span>
          ) : (
            <Input
              aria-label="Workflow name"
              className="h-8 max-w-[320px] border-transparent bg-transparent text-[14px] font-semibold hover:border-border"
              value={current.name}
              onChange={(e) => {
                setCurrent({ ...current, name: e.target.value });
                setDirty(true);
              }}
            />
          )}
          {readOnly && <Badge>template · read-only</Badge>}
          {dirty && <Badge tone="warn">unsaved</Badge>}
          <div className="ml-auto flex items-center gap-1.5">
            {!readOnly && (
              <Button size="sm" onClick={addStep}>
                <Plus className="size-3.5" /> Step
              </Button>
            )}
            <Button size="sm" onClick={duplicate} disabled={!current.steps.length && !nodes.length}>
              <Copy className="size-3.5" /> Duplicate
            </Button>
            {!readOnly && current.id && (
              <Button size="sm" variant="ghost" onClick={() => void remove()} aria-label="Delete workflow">
                <Trash2 className="size-3.5" />
              </Button>
            )}
            {!readOnly && (
              <Button size="sm" variant="primary" loading={saving} disabled={!dirty} onClick={() => void save()}>
                <Save className="size-3.5" /> Save
              </Button>
            )}
            <Button size="sm" variant="subtle" disabled={!current.id || dirty} onClick={() => useApp.getState().setNewSessionOpen(true, { mode: 'custom', workflowId: current.id })}>
              <MessagesSquare className="size-3.5" /> Use in session
            </Button>
          </div>
        </header>
        <div className="min-h-0 flex-1">
          <ReactFlow
            key={viewKey}
            nodes={nodes}
            edges={edges}
            nodeTypes={nodeTypes}
            onNodesChange={onNodesChange}
            onEdgesChange={onEdgesChange}
            onConnect={onConnect}
            isValidConnection={isValidConnection}
            onNodeClick={(_, n) => setSelectedId(n.id)}
            onPaneClick={() => setSelectedId(undefined)}
            nodesDraggable={!readOnly}
            nodesConnectable={!readOnly}
            deleteKeyCode={readOnly ? null : ['Delete', 'Backspace']}
            defaultEdgeOptions={{ animated: false }}
            fitView
            fitViewOptions={{ padding: { x: '56px', y: '40px' }, maxZoom: 1 }}
            proOptions={{ hideAttribution: true }}
          >
            <Background variant={BackgroundVariant.Dots} gap={18} size={1.2} />
            <Controls showInteractive={false} />
          </ReactFlow>
        </div>
      </section>

      <aside className="tray w-[330px] shrink-0 overflow-y-auto p-4">
        <div key={selected?.id ?? 'workflow'} className="reveal space-y-3">
          {selected ? (
            <>
              <div className="flex items-center">
                <BentoLabel>Step</BentoLabel>
                {!readOnly && (
                  <button className="ml-auto text-[11.5px] text-danger hover:underline" onClick={() => removeStep(selected.id)}>
                    Remove step
                  </button>
                )}
              </div>
              <Field label="Id (used in templates)" hint={<>Reference its result as <code className="font-mono">{`{{steps.${selected.id}.output}}`}</code></>}>
                <Input key={selected.id} defaultValue={selected.id} disabled={readOnly} className="font-mono" onBlur={(e) => renameStep(selected.id, e.target.value)} />
              </Field>
              <Field label="Title">
                <Input value={selected.data.title} disabled={readOnly} onChange={(e) => updateStep(selected.id, { title: e.target.value })} />
              </Field>
              <Field label="Assigned to" hint="Role placeholders resolve to the session's participants when the workflow runs.">
                <Select className="w-full" value={ASSIGNEES.some((a) => a.value === selected.data.assignee) ? selected.data.assignee : 'custom'} disabled={readOnly} onChange={(e) => updateStep(selected.id, { assignee: e.target.value === 'custom' ? 'agent-id' : e.target.value })}>
                  {ASSIGNEES.map((a) => (
                    <option key={a.value} value={a.value}>
                      {a.label}
                    </option>
                  ))}
                  <option value="custom">A specific participant…</option>
                </Select>
              </Field>
              {!ASSIGNEES.some((a) => a.value === selected.data.assignee) && (
                <Field label="Participant handle">
                  <Input value={selected.data.assignee} disabled={readOnly} onChange={(e) => updateStep(selected.id, { assignee: e.target.value.trim() })} />
                </Field>
              )}
              <Field label="Prompt" hint={<>Variables: <code className="font-mono">{'{{goal}} {{deps}} {{testCommand}} {{steps.<id>.output|summary|verification}}'}</code></>}>
                <Textarea rows={8} className="font-mono text-[12px]" value={selected.data.prompt} disabled={readOnly} onChange={(e) => updateStep(selected.id, { prompt: e.target.value })} />
              </Field>
              <div className="card space-y-2.5 p-3">
                <Switch label="May modify files" checked={selected.data.writeAccess} disabled={readOnly} onChange={(v) => updateStep(selected.id, { writeAccess: v, worktree: v && selected.data.worktree })} />
                <Switch label="Isolated git worktree" checked={selected.data.writeAccess && selected.data.worktree} disabled={readOnly || !selected.data.writeAccess} onChange={(v) => updateStep(selected.id, { worktree: v })} />
                <div className="text-[11px] text-faint">Parallel writers need isolated worktrees; their branches are merged only after your approval in Code review.</div>
              </div>
              <Field label="Verification commands" hint="One per line, run in the step's directory after it finishes. A failure stops dependent steps.">
                <Textarea
                  rows={3}
                  className="font-mono text-[12px]"
                  value={selected.data.verification.join('\n')}
                  disabled={readOnly}
                  placeholder="{{testCommand}}"
                  onChange={(e) => updateStep(selected.id, { verification: e.target.value.split('\n') })}
                />
              </Field>
            </>
          ) : (
            <>
              <BentoLabel>Workflow</BentoLabel>
              <Field label="Description">
                <Textarea
                  rows={4}
                  value={current.description}
                  disabled={readOnly}
                  placeholder="What this workflow is for"
                  onChange={(e) => {
                    setCurrent({ ...current, description: e.target.value });
                    setDirty(true);
                  }}
                />
              </Field>
              <div className="card space-y-2 p-3 text-[12px] leading-relaxed text-muted">
                <div className="font-medium text-fg">How it runs</div>
                <p>Each step becomes a tracked task for its agent. A step starts when every step pointing into it has finished; independent steps run in parallel.</p>
                <p>Drag from a step's right handle to another step to add a dependency. Select a step or arrow and press Delete to remove it.</p>
                <p>Agents still need your approval for risky actions, and nothing is merged or pushed without it.</p>
              </div>
              <div className="grid grid-cols-3 gap-2 text-center">
                {[
                  { n: nodes.length, l: 'steps' },
                  { n: edges.length, l: 'links' },
                  { n: nodes.filter((x) => x.data.writeAccess).length, l: 'writers' },
                ].map((s) => (
                  <div key={s.l} className="card py-2">
                    <div className="numeral text-[18px] font-semibold">{s.n}</div>
                    <div className="text-[11px] text-muted">{s.l}</div>
                  </div>
                ))}
              </div>
            </>
          )}
        </div>
      </aside>
    </div>
  );
}
