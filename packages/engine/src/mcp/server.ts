import type { IncomingMessage, ServerResponse } from 'node:http';
import { NodeStreamableHTTPServerTransport } from '@modelcontextprotocol/node';
import { McpServer } from '@modelcontextprotocol/server';
import * as z from 'zod';
import {
  newId,
  nowIso,
  TERMINAL_TASK_STATES,
  truncateMiddle,
  type AgentMessage,
  type MemoryEntry,
  type Task,
} from '@alien/shared';
import { CollaborationError, type Caller, type CollaborationService } from '../comms/collaboration.js';
import { digestId, memoryIndexRow } from '../context/memory.js';
import { describePermissions } from '../context/prompts.js';
import type { EventBus } from '../events/bus.js';
import type { Logger } from '../observability/logger.js';
import type { Store } from '../persistence/store.js';
import type { ProviderRegistry } from '../providers/registry.js';
import type { AgentRuntime } from '../sessions/runtime.js';
import type { McpTokenHub } from './tokens.js';

const MAX_RESULT_CHARS = 24_000;

export interface ToolRegistryBridge {
  listForAgent(caller: Caller): Promise<{ id: string; name: string; description: string; args?: string }[]>;
  runForAgent(caller: Caller, toolId: string, args: Record<string, unknown>): Promise<{ ok: boolean; output: string }>;
}

export interface McpDeps {
  store: Store;
  bus: EventBus;
  tokens: McpTokenHub;
  collab: CollaborationService;
  runtime: AgentRuntime;
  providers: ProviderRegistry;
  log: Logger;
  tools?: () => ToolRegistryBridge | undefined;
}

type ToolResult = { content: { type: 'text'; text: string }[]; isError?: boolean };

const ok = (text: string): ToolResult => ({ content: [{ type: 'text', text: truncateMiddle(text, MAX_RESULT_CHARS) }] });
const fail = (text: string): ToolResult => ({ content: [{ type: 'text', text }], isError: true });

function describeTask(t: Task): Record<string, unknown> {
  return {
    task_id: t.id,
    kind: t.kind,
    from: t.requester,
    to: t.assignee,
    title: t.title,
    status: t.status,
    depth: t.depth,
    write_access: t.writeAccess,
    created_at: t.createdAt,
    completed_at: t.completedAt,
    summary: t.resultSummary,
    error: t.error,
  };
}

function formatResponse(task: Task, response: AgentMessage | undefined): string {
  const header = `Task ${task.id} (${task.kind} → ${task.assignee}) ${task.status}.`;
  if (task.status !== 'completed') return `${header}${task.error ? ` ${task.error}` : ''}`;
  const body = response?.content ?? task.resultFull ?? '';
  return [header, task.resultSummary ? `Summary: ${task.resultSummary}` : '', '', `Full response from ${task.assignee}:`, body].filter((l) => l !== undefined).join('\n');
}

/** Builds the per-caller MCP server exposing the Murmuration collaboration tools. */
/** Tools offered in every session; the rest exist only when several agents collaborate. */
const ALWAYS_AVAILABLE = new Set(['memory_search', 'memory_get', 'memory_write', 'session_digest', 'list_tools', 'run_tool']);

export function buildMcpServer(deps: McpDeps, caller: Caller): McpServer {
  const mcp = new McpServer({ name: 'murmur', version: '0.1.0' });
  const session = deps.store.getSession(caller.sessionId);
  const collaborative = Boolean(session && session.mode !== 'single' && deps.store.listParticipants(session.id).length > 1);
  const server = {
    registerTool: ((name: string, config: unknown, cb: unknown) => {
      if (collaborative || ALWAYS_AVAILABLE.has(name)) (mcp.registerTool as (n: string, c: unknown, f: unknown) => unknown)(name, config, cb);
    }) as McpServer['registerTool'],
  };
  const guard = async (name: string, fn: () => Promise<ToolResult> | ToolResult): Promise<ToolResult> => {
    try {
      const result = await fn();
      deps.log.debug('mcp tool', { tool: name, caller: caller.participantId, isError: Boolean(result.isError) });
      return result;
    } catch (err) {
      const message = err instanceof CollaborationError ? err.message : `Internal error: ${(err as Error).message}`;
      deps.log.warn('mcp tool failed', { tool: name, caller: caller.participantId, err: (err as Error).message });
      return fail(message);
    }
  };
  const filesSchema = z
    .array(z.object({ path: z.string(), start_line: z.number().int().optional(), end_line: z.number().int().optional(), note: z.string().optional() }))
    .max(40)
    .optional()
    .describe('Relevant file paths (and optional line ranges) the other agent should look at');
  const toRefs = (files?: { path: string; start_line?: number; end_line?: number; note?: string }[]) =>
    (files ?? []).map((f) => ({ path: f.path, startLine: f.start_line, endLine: f.end_line, note: f.note }));

  server.registerTool(
    'list_agents',
    { description: 'List the participants of this session (ids, providers, roles, status, permissions). Use the id with the other tools.', inputSchema: z.object({}) },
    () =>
      guard('list_agents', () => {
        const session = deps.store.getSession(caller.sessionId)!;
        const agents = deps.store.listParticipants(caller.sessionId).map((p) => {
          const info = deps.providers.info(p.providerId);
          return {
            id: p.id,
            name: p.displayName,
            provider: info?.displayName ?? p.providerId,
            vendor: info?.vendor,
            role: p.role,
            primary: p.id === session.primaryParticipantId,
            you: p.id === caller.participantId,
            model: p.model ?? info?.defaultModel ?? 'default',
            status: p.status,
            busy: deps.runtime.isBusy(caller.sessionId, p.id),
            permissions: describePermissions(p.permissions),
            available: info ? info.install.state === 'installed' && info.auth.state !== 'unauthenticated' && info.config.enabled : false,
          };
        });
        return ok(JSON.stringify({ session: session.title, mode: session.mode, agents }, null, 2));
      }),
  );

  server.registerTool(
    'ask_agent',
    {
      description:
        'Consult another agent and get its answer (synchronous). Use for a second opinion, design input, or a focused question. The other agent cannot see your conversation: include all needed context. The answer is read-only analysis unless you delegate a task instead.',
      inputSchema: z.object({
        agent: z.string().describe('Participant id, e.g. "codex"'),
        question: z.string().min(1).describe('Self-contained question with goal, constraints and what you need back'),
        context: z.string().optional().describe('Extra context: code excerpts, error output, your current plan'),
        files: filesSchema,
        wait: z.boolean().optional().describe('Wait for the answer (default true)'),
        timeout_seconds: z.number().int().min(5).max(3600).optional(),
      }),
    },
    (args) =>
      guard('ask_agent', async () => {
        const res = await deps.collab.createAgentRequest(caller, {
          kind: 'consultation',
          to: args.agent,
          instructions: args.question,
          extraContext: args.context,
          files: toRefs(args.files),
          wait: args.wait ?? true,
          timeoutSec: args.timeout_seconds,
        });
        if (res.timedOutWaiting || !TERMINAL_TASK_STATES.includes(res.task.status)) {
          return ok(`Still running after ${res.waitedSec ?? 0} s. Task id: ${res.task.id}. Call wait_for_task or get_agent_response later; you will also be notified when it completes.`);
        }
        return res.task.status === 'completed' ? ok(formatResponse(res.task, res.response)) : fail(formatResponse(res.task, res.response));
      }),
  );

  server.registerTool(
    'delegate_task',
    {
      description:
        'Delegate a piece of work to another agent. Returns a task id immediately (asynchronous) unless wait=true. With write_access the agent works in an isolated git worktree on its own branch; you review and merge the result.',
      inputSchema: z.object({
        agent: z.string(),
        title: z.string().min(1).max(200),
        instructions: z.string().min(1).describe('Self-contained instructions: goal, scope, constraints, files'),
        acceptance_criteria: z.string().optional(),
        files: filesSchema,
        write_access: z.boolean().optional().describe('Allow the agent to modify files (isolated worktree). Default false.'),
        wait: z.boolean().optional().describe('Block until the task finishes (default false)'),
        timeout_seconds: z.number().int().min(5).max(3600).optional(),
      }),
    },
    (args) =>
      guard('delegate_task', async () => {
        const res = await deps.collab.createAgentRequest(caller, {
          kind: 'delegation',
          to: args.agent,
          title: args.title,
          instructions: args.instructions,
          acceptanceCriteria: args.acceptance_criteria,
          files: toRefs(args.files),
          writeAccess: args.write_access ?? false,
          wait: args.wait ?? false,
          timeoutSec: args.timeout_seconds,
        });
        if (!args.wait || res.timedOutWaiting) {
          return ok(JSON.stringify({ task_id: res.task.id, status: res.task.status, note: 'You will receive the result automatically when it completes; you can also call wait_for_task.' }, null, 2));
        }
        return res.task.status === 'completed' ? ok(formatResponse(res.task, res.response)) : fail(formatResponse(res.task, res.response));
      }),
  );

  server.registerTool(
    'request_review',
    {
      description: 'Ask another agent for an independent code review (read-only). Describe what to review (diff, files, commit range) and what to focus on.',
      inputSchema: z.object({
        agent: z.string(),
        scope: z.string().min(1).describe('What to review, e.g. "uncommitted changes in src/db" or "commit abc123..HEAD"'),
        focus: z.string().optional().describe('Correctness, security, performance, tests, …'),
        files: filesSchema,
        wait: z.boolean().optional().describe('Wait for the review (default true)'),
        timeout_seconds: z.number().int().min(5).max(3600).optional(),
      }),
    },
    (args) =>
      guard('request_review', async () => {
        const res = await deps.collab.createAgentRequest(caller, {
          kind: 'review',
          to: args.agent,
          title: `Review: ${args.scope.slice(0, 120)}`,
          instructions: `Please review: ${args.scope}${args.focus ? `\nFocus on: ${args.focus}` : ''}\nReport concrete findings with file paths and line numbers, ordered by severity, and say explicitly if you found no issues.`,
          files: toRefs(args.files),
          wait: args.wait ?? true,
          timeoutSec: args.timeout_seconds,
        });
        if (res.timedOutWaiting || !TERMINAL_TASK_STATES.includes(res.task.status)) return ok(`Review still running. Task id: ${res.task.id}.`);
        return res.task.status === 'completed' ? ok(formatResponse(res.task, res.response)) : fail(formatResponse(res.task, res.response));
      }),
  );

  server.registerTool(
    'send_message',
    {
      description: 'Send a typed message to another agent (or "user", or "broadcast"). Use for clarifications, disagreements, progress or follow-ups. Agents receive it as soon as they are free.',
      inputSchema: z.object({
        to: z.string(),
        type: z.enum(['question', 'clarification', 'disagreement', 'progress', 'review_feedback', 'response', 'error']),
        content: z.string().min(1),
        task_id: z.string().optional(),
        in_reply_to: z.string().optional(),
      }),
    },
    (args) =>
      guard('send_message', () => {
        const m = deps.collab.sendMessage(caller, { to: args.to, type: args.type, content: args.content, taskId: args.task_id, inReplyTo: args.in_reply_to });
        return ok(JSON.stringify({ message_id: m.id, delivered_to: args.to }, null, 2));
      }),
  );

  server.registerTool(
    'get_task_status',
    { description: 'Get the status of a task.', inputSchema: z.object({ task_id: z.string() }) },
    (args) => guard('get_task_status', () => ok(JSON.stringify(describeTask(deps.collab.getTask(caller, args.task_id)), null, 2))),
  );

  server.registerTool(
    'get_agent_response',
    { description: 'Get the full response of a completed task.', inputSchema: z.object({ task_id: z.string() }) },
    (args) =>
      guard('get_agent_response', () => {
        const task = deps.collab.getTask(caller, args.task_id);
        if (!TERMINAL_TASK_STATES.includes(task.status)) return ok(`Task ${task.id} is ${task.status}; no response yet.`);
        const response = task.responseMessageId ? deps.store.getMessage(task.responseMessageId) : undefined;
        return ok(formatResponse(task, response));
      }),
  );

  server.registerTool(
    'wait_for_task',
    {
      description: 'Wait until the given tasks finish (or the timeout passes) and return their status and summaries.',
      inputSchema: z.object({ task_ids: z.array(z.string()).min(1).max(20), timeout_seconds: z.number().int().min(1).max(3600).optional() }),
    },
    (args) =>
      guard('wait_for_task', async () => {
        const tasks = await deps.collab.waitForTasks(caller, args.task_ids, args.timeout_seconds ?? 600);
        return ok(JSON.stringify(tasks.map(describeTask), null, 2));
      }),
  );

  server.registerTool(
    'list_session_messages',
    {
      description: 'Read recent messages of the shared session (summaries), optionally filtered by participant or task.',
      inputSchema: z.object({ participant: z.string().optional(), task_id: z.string().optional(), limit: z.number().int().min(1).max(100).optional() }),
    },
    (args) =>
      guard('list_session_messages', () => {
        const messages = deps.store.listMessages(caller.sessionId, { participant: args.participant, taskId: args.task_id, limit: args.limit ?? 30 });
        return ok(
          JSON.stringify(
            messages.map((m) => ({ id: m.id, from: m.from, to: m.to, type: m.type, task_id: m.taskId, at: m.createdAt, text: m.summary ?? truncateMiddle(m.content, 1200) })),
            null,
            2,
          ),
        );
      }),
  );

  server.registerTool(
    'cancel_task',
    { description: 'Cancel a task you requested (and everything it spawned).', inputSchema: z.object({ task_id: z.string(), reason: z.string().optional() }) },
    (args) =>
      guard('cancel_task', async () => {
        deps.collab.getTask(caller, args.task_id);
        const t = await deps.collab.cancelTask(args.task_id, args.reason ?? `Cancelled by ${caller.participantId}`, caller.participantId);
        return ok(JSON.stringify(describeTask(t), null, 2));
      }),
  );

  server.registerTool(
    'report_progress',
    { description: 'Post a short progress update to your requester (visible in the shared timeline).', inputSchema: z.object({ message: z.string().min(1).max(4000), task_id: z.string().optional() }) },
    (args) =>
      guard('report_progress', () => {
        const m = deps.collab.reportProgress(caller, args.task_id, args.message);
        return ok(`Posted progress update ${m.id}.`);
      }),
  );

  server.registerTool(
    'complete_task',
    {
      description: 'Explicitly record the result of a task assigned to you (otherwise your final message is used).',
      inputSchema: z.object({ task_id: z.string(), summary: z.string().min(1).max(2000), details: z.string().max(50_000).optional() }),
    },
    (args) =>
      guard('complete_task', () => {
        deps.collab.completeTask(caller, args.task_id, args.summary, args.details);
        return ok(`Result recorded for ${args.task_id}. Finish your turn to deliver it.`);
      }),
  );

  server.registerTool(
    'get_task_diff',
    { description: 'Show the code changes (unified diff) a delegated write task made on its isolated branch.', inputSchema: z.object({ task_id: z.string() }) },
    (args) =>
      guard('get_task_diff', async () => {
        const patch = await deps.collab.taskDiff(caller, args.task_id);
        return ok(patch.trim() ? patch : 'No changes on the task branch.');
      }),
  );

  server.registerTool(
    'merge_task_changes',
    {
      description:
        'Merge a finished write task’s branch into the project branch. Conflicts are predicted first; the user must approve every merge. Review the diff before calling this.',
      inputSchema: z.object({ task_id: z.string() }),
    },
    (args) =>
      guard('merge_task_changes', async () => {
        const outcome = await deps.collab.requestMerge(caller, args.task_id);
        const text = `${outcome.message}${outcome.conflicts.length ? `\nConflicting files: ${outcome.conflicts.join(', ')}` : ''}`;
        return outcome.merged ? ok(text) : fail(text);
      }),
  );

  server.registerTool(
    'memory_search',
    {
      description:
        'Search the shared project memory (decisions, conventions, findings, test results). Returns a compact index (id, kind, title, snippet); fetch full entries with memory_get only for the ids you need.',
      inputSchema: z.object({ query: z.string().min(1), limit: z.number().int().min(1).max(30).optional() }),
    },
    (args) =>
      guard('memory_search', () => {
        const session = deps.store.getSession(caller.sessionId)!;
        const hits = deps.store.searchMemories(session.projectId, args.query, args.limit ?? 10);
        return ok(JSON.stringify(hits.map(memoryIndexRow), null, 2));
      }),
  );

  server.registerTool(
    'memory_get',
    { description: 'Fetch full shared-memory entries by id (from memory_search).', inputSchema: z.object({ ids: z.array(z.string()).min(1).max(10) }) },
    (args) =>
      guard('memory_get', () => {
        const session = deps.store.getSession(caller.sessionId)!;
        const entries = deps.store.getMemories(args.ids).filter((m) => m.projectId === session.projectId);
        return ok(JSON.stringify(entries.map((m) => ({ id: m.id, kind: m.kind, scope: m.scope, title: m.title, content: truncateMiddle(m.content, 6000), source: m.source, pinned: m.pinned, updated_at: m.updatedAt })), null, 2));
      }),
  );

  server.registerTool(
    'session_digest',
    { description: 'The rolling digest of this session: requests, finished work with summaries, tests, branches, decisions and work in progress.', inputSchema: z.object({}) },
    () =>
      guard('session_digest', () => {
        const entry = deps.store.getMemory(digestId(caller.sessionId));
        return ok(entry ? entry.content : 'No digest yet: nothing has finished in this session.');
      }),
  );

  server.registerTool(
    'memory_write',
    {
      description: 'Record a durable fact in shared memory so other agents and later sessions can use it (architecture decisions, conventions, important findings, test results).',
      inputSchema: z.object({
        kind: z.enum(['decision', 'convention', 'finding', 'preference', 'test_result', 'todo', 'note']),
        title: z.string().min(1).max(200),
        content: z.string().min(1).max(20_000),
        scope: z.enum(['project', 'session']).optional(),
        tags: z.array(z.string().max(40)).max(10).optional(),
      }),
    },
    (args) =>
      guard('memory_write', () => {
        const session = deps.store.getSession(caller.sessionId)!;
        const scope = args.scope ?? 'session';
        const entry: MemoryEntry = {
          id: newId('mem'),
          projectId: session.projectId,
          scope,
          scopeId: scope === 'project' ? session.projectId : session.id,
          kind: args.kind,
          title: args.title,
          content: args.content,
          tags: args.tags ?? [],
          source: caller.participantId,
          createdAt: nowIso(),
          updatedAt: nowIso(),
        };
        deps.store.insertMemory(entry);
        const item = deps.store.appendTimeline({
          sessionId: session.id,
          kind: 'status',
          actor: caller.participantId,
          data: { kind: 'status', level: 'info', text: `${caller.participantId} saved ${args.kind} to ${scope} memory: ${args.title}` },
        });
        deps.bus.emit({ type: 'timeline.upsert', item });
        return ok(`Saved memory ${entry.id}.`);
      }),
  );

  server.registerTool(
    'list_tools',
    { description: 'List external tools (CLI harnesses, project scripts, custom tools) you are allowed to run with run_tool.', inputSchema: z.object({}) },
    () =>
      guard('list_tools', async () => {
        const bridge = deps.tools?.();
        if (!bridge) return ok('[]');
        return ok(JSON.stringify(await bridge.listForAgent(caller), null, 2));
      }),
  );

  server.registerTool(
    'run_tool',
    {
      description: 'Run an enabled external tool by id with arguments (see list_tools). Output is returned as text/JSON.',
      inputSchema: z.object({ tool_id: z.string(), args: z.record(z.string(), z.unknown()).optional() }),
    },
    (args) =>
      guard('run_tool', async () => {
        const bridge = deps.tools?.();
        if (!bridge) return fail('No tool registry is available.');
        const res = await bridge.runForAgent(caller, args.tool_id, args.args ?? {});
        return res.ok ? ok(res.output) : fail(res.output);
      }),
  );

  return mcp;
}

/** HTTP handler for /mcp: authenticates the bearer token and serves a per-request (stateless) MCP server. */
export function createMcpHttpHandler(deps: McpDeps) {
  return async (req: IncomingMessage, res: ServerResponse, body: unknown): Promise<void> => {
    const auth = req.headers.authorization ?? '';
    const token = auth.startsWith('Bearer ') ? auth.slice(7).trim() : undefined;
    const binding = deps.tokens.resolve(token);
    if (!binding) {
      res.writeHead(401, { 'Content-Type': 'application/json', 'WWW-Authenticate': 'Bearer' });
      res.end(JSON.stringify({ error: 'unauthorized' }));
      return;
    }
    const session = deps.store.getSession(binding.sessionId);
    if (!session || !deps.store.getParticipant(binding.sessionId, binding.participantId)) {
      res.writeHead(403, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: 'session or participant no longer exists' }));
      return;
    }
    const caller: Caller = { sessionId: binding.sessionId, participantId: binding.participantId, workspaceKey: binding.workspaceKey };
    const server = buildMcpServer(deps, caller);
    const transport = new NodeStreamableHTTPServerTransport({ sessionIdGenerator: undefined });
    res.on('close', () => {
      void transport.close();
      void server.close();
    });
    await server.connect(transport);
    await transport.handleRequest(req, res, body);
  };
}
