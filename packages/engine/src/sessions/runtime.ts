import { appendFileSync, mkdirSync } from 'node:fs';
import { join, normalize } from 'node:path';
import {
  newId,
  nowIso,
  redactSecrets,
  truncateEnd,
  type AgentRun,
  type Participant,
  type PermissionProfile,
  type RunUsage,
  type Session,
  type Task,
  type TimelineData,
  type TimelineItem,
} from '@alien/shared';
import type { EventBus } from '../events/bus.js';
import type { McpTokenHub } from '../mcp/tokens.js';
import type { Logger } from '../observability/logger.js';
import type { PermissionManager } from '../permissions/manager.js';
import type { Store } from '../persistence/store.js';
import type { ProviderRegistry } from '../providers/registry.js';
import type { AgentEvent, AgentSession, TurnImage, TurnResult } from '../providers/types.js';
import type { Scheduler } from './scheduler.js';

export class ProviderUnavailableError extends Error {
  constructor(
    message: string,
    readonly providerId: string,
    readonly reason: 'not_installed' | 'not_authenticated' | 'disabled' | 'unknown_provider',
  ) {
    super(message);
    this.name = 'ProviderUnavailableError';
  }
}

export interface TurnRequest {
  session: Session;
  participant: Participant;
  prompt: string;
  cwd: string;
  task?: Task;
  /** Who will receive this output (shown as "→ recipient" in the timeline). */
  recipient?: string;
  /** Read-only or read-write access for this turn (separate native sessions per access mode). */
  access: 'ro' | 'rw';
  writableRoots: string[];
  readableRoots: string[];
  additionalDirectories?: string[];
  instructions: string;
  collaboration: boolean;
  /** Optional abort signal (task cancellation while queued). */
  signal?: AbortSignal;
  /** Images the user attached to this turn. */
  images?: TurnImage[];
}

export interface TurnOutcome {
  run: AgentRun;
  result: TurnResult;
}

interface LiveSession {
  key: string;
  sessionId: string;
  participantId: string;
  providerId: string;
  workspaceKey: string;
  storageKey: string;
  cwd: string;
  agent: AgentSession;
  token?: string;
  fingerprint: string;
  permissions: PermissionProfile;
  writableRoots: string[];
  readableRoots: string[];
  currentRun?: AgentRun;
  currentTask?: Task;
  unsubscribe: () => void;
  onEvent?: (e: AgentEvent) => void;
}

export interface RuntimeDeps {
  store: Store;
  bus: EventBus;
  providers: ProviderRegistry;
  permissions: PermissionManager;
  scheduler: Scheduler;
  tokens: McpTokenHub;
  log: Logger;
  runDir: string;
  transcriptsDir: string;
  mcpUrl: () => string | undefined;
  mcpServerName: string;
  toolTimeoutSec: () => number;
  onRunChanged: (sessionId: string) => void;
  /** Folder of an installed skill pack (written into the data folder at startup). */
  skillPackDir?: (name: 'superpowers') => string | undefined;
}

const canonical = (p: string) => (process.platform === 'win32' ? normalize(p).toLowerCase() : normalize(p)).replace(/[\\/]+$/, '');

export function effectivePermissions(participant: Participant, access: 'ro' | 'rw'): PermissionProfile {
  if (access === 'ro') return { ...participant.permissions, fileWrite: 'none' };
  return participant.permissions;
}

/** Maps normalized agent events of one turn onto persisted timeline items. */
class TimelineMapper {
  private readonly items = new Map<string, { item: TimelineItem; text: string; pending: string; lastPersist: number }>();
  private flushTimer?: NodeJS.Timeout;
  private planItemId?: string;
  usage: RunUsage = {};

  constructor(
    private readonly deps: RuntimeDeps,
    private readonly sessionId: string,
    private readonly actor: string,
    private readonly runId: string,
    private readonly taskId: string | undefined,
    private readonly recipient: string | undefined,
  ) {}

  private append(kind: TimelineItem['kind'], data: TimelineData): TimelineItem {
    const item = this.deps.store.appendTimeline({ sessionId: this.sessionId, kind, actor: this.actor, runId: this.runId, taskId: this.taskId, data });
    this.deps.bus.emit({ type: 'timeline.upsert', item });
    return item;
  }

  private update(itemId: string, data: TimelineData): void {
    const item = this.deps.store.updateTimelineData(itemId, data);
    if (item) this.deps.bus.emit({ type: 'timeline.upsert', item });
  }

  private textItem(nativeId: string, kind: 'agent_output' | 'reasoning') {
    const key = `${kind}:${nativeId}`;
    let entry = this.items.get(key);
    if (!entry) {
      const data: TimelineData =
        kind === 'agent_output' ? { kind, text: '', streaming: true, recipient: this.recipient } : { kind, text: '', streaming: true };
      entry = { item: this.append(kind, data), text: '', pending: '', lastPersist: Date.now() };
      this.items.set(key, entry);
    }
    return entry;
  }

  private scheduleFlush(): void {
    if (this.flushTimer) return;
    this.flushTimer = setTimeout(() => {
      this.flushTimer = undefined;
      this.flush(false);
    }, 40);
  }

  private flush(final: boolean): void {
    for (const [key, entry] of this.items) {
      if (entry.pending) {
        this.deps.bus.emit({ type: 'timeline.delta', sessionId: this.sessionId, itemId: entry.item.id, delta: entry.pending });
        entry.pending = '';
      }
      const isText = key.startsWith('agent_output:') || key.startsWith('reasoning:');
      if (isText && !final && Date.now() - entry.lastPersist > 1000) {
        entry.lastPersist = Date.now();
        const data = entry.item.data;
        if (data.kind === 'agent_output' || data.kind === 'reasoning') {
          this.deps.store.updateTimelineData(entry.item.id, { ...data, text: entry.text, streaming: true });
        }
      }
    }
  }

  handle(event: AgentEvent): void {
    if ((event.type === 'text_delta' || event.type === 'reasoning_delta') && !event.delta) return;
    switch (event.type) {
      case 'text_delta': {
        const e = this.textItem(event.itemId, 'agent_output');
        e.text += event.delta;
        e.pending += event.delta;
        this.scheduleFlush();
        return;
      }
      case 'reasoning_delta': {
        const e = this.textItem(event.itemId, 'reasoning');
        e.text += event.delta;
        e.pending += event.delta;
        this.scheduleFlush();
        return;
      }
      case 'text_completed':
      case 'reasoning_completed': {
        const kind = event.type === 'text_completed' ? 'agent_output' : 'reasoning';
        if (!event.text && !this.items.has(`${kind}:${event.itemId}`)) return;
        const e = this.textItem(event.itemId, kind);
        e.text = event.text;
        e.pending = '';
        const data: TimelineData =
          kind === 'agent_output' ? { kind, text: event.text, streaming: false, recipient: this.recipient } : { kind, text: event.text, streaming: false };
        e.item = { ...e.item, data };
        this.update(e.item.id, data);
        return;
      }
      case 'tool_started': {
        const key = `tool:${event.itemId}`;
        if (this.items.has(key)) return;
        const item = this.append('tool', {
          kind: 'tool',
          toolName: event.toolName,
          title: event.title,
          toolKind: event.toolKind,
          status: 'running',
          input: event.input ? redactSecrets(event.input) : undefined,
          files: event.files,
          nativeId: event.itemId,
        });
        this.items.set(key, { item, text: '', pending: '', lastPersist: Date.now() });
        return;
      }
      case 'tool_output': {
        const entry = this.items.get(`tool:${event.itemId}`);
        if (!entry) return;
        entry.text = truncateEnd(entry.text + event.delta, 8000);
        if (Date.now() - entry.lastPersist > 500 && entry.item.data.kind === 'tool') {
          entry.lastPersist = Date.now();
          const data: TimelineData = { ...entry.item.data, output: redactSecrets(entry.text) };
          entry.item = { ...entry.item, data };
          this.update(entry.item.id, data);
        }
        return;
      }
      case 'tool_completed': {
        let entry = this.items.get(`tool:${event.itemId}`);
        if (!entry) {
          this.handle({ type: 'tool_started', itemId: event.itemId, toolName: 'tool', title: event.title ?? 'Tool call', toolKind: 'other' });
          entry = this.items.get(`tool:${event.itemId}`)!;
        }
        if (entry.item.data.kind !== 'tool') return;
        const output = event.output ?? entry.text;
        const data: TimelineData = {
          ...entry.item.data,
          status: event.status,
          title: event.title ?? entry.item.data.title,
          output: output ? redactSecrets(truncateEnd(output, 8000)) : undefined,
        };
        entry.item = { ...entry.item, data };
        this.update(entry.item.id, data);
        return;
      }
      case 'plan': {
        const data: TimelineData = { kind: 'plan', entries: event.entries };
        if (this.planItemId) this.update(this.planItemId, data);
        else this.planItemId = this.append('plan', data).id;
        return;
      }
      case 'usage':
        this.usage = { ...this.usage, ...Object.fromEntries(Object.entries(event.usage).filter(([, v]) => v !== undefined)) };
        return;
      case 'rate_limit':
        this.deps.providers.updateUsage(event.snapshot);
        return;
      case 'notice':
        this.append('status', { kind: 'status', level: event.level, text: event.text });
        return;
      default:
        return;
    }
  }

  finish(): void {
    if (this.flushTimer) clearTimeout(this.flushTimer);
    this.flushTimer = undefined;
    this.flush(true);
    for (const [key, entry] of this.items) {
      const data = entry.item.data;
      if ((data.kind === 'agent_output' || data.kind === 'reasoning') && data.streaming) {
        this.update(entry.item.id, { ...data, text: entry.text, streaming: false });
      }
      if (data.kind === 'tool' && data.status === 'running' && key.startsWith('tool:')) {
        this.update(entry.item.id, { ...data, status: 'failed', output: data.output ?? 'Interrupted' });
      }
    }
  }
}

export class AgentRuntime {
  private readonly live = new Map<string, LiveSession>();
  /** One abort signal per run for its whole lifetime: queued, starting (process spawn) and running. */
  private readonly runAborts = new Map<string, AbortController>();
  private readonly activeRuns = new Map<string, { run: AgentRun; live?: LiveSession }>();

  constructor(private readonly deps: RuntimeDeps) {
    mkdirSync(deps.runDir, { recursive: true });
    mkdirSync(deps.transcriptsDir, { recursive: true });
  }

  /** The task a participant's live session is currently working on (for MCP caller attribution). */
  callerContext(sessionId: string, participantId: string, workspaceKey: string): { run?: AgentRun; task?: Task; live?: LiveSession } {
    for (const live of this.live.values()) {
      if (live.sessionId === sessionId && live.participantId === participantId && live.workspaceKey === workspaceKey) {
        return { run: live.currentRun, task: live.currentTask, live };
      }
    }
    return {};
  }

  isBusy(sessionId: string, participantId: string): boolean {
    for (const live of this.live.values()) {
      if (live.sessionId === sessionId && live.participantId === participantId && live.agent.busy) return true;
    }
    for (const { run } of this.activeRuns.values()) {
      if (run.sessionId === sessionId && run.participantId === participantId) return true;
    }
    return false;
  }

  activeRunList(sessionId?: string): AgentRun[] {
    return [...this.activeRuns.values()].map((a) => a.run).filter((r) => !sessionId || r.sessionId === sessionId);
  }

  suspendRun(runId: string): void {
    this.deps.scheduler.suspend(runId);
  }

  resumeRun(runId: string): void {
    this.deps.scheduler.resume(runId);
  }

  private emitRun(run: AgentRun): void {
    this.deps.store.upsertRun(run);
    this.deps.bus.emit({ type: 'run.updated', run });
  }

  private setParticipantStatus(sessionId: string, participantId: string, status: Participant['status'], detail?: string): void {
    const p = this.deps.store.getParticipant(sessionId, participantId);
    if (!p) return;
    if (p.status === status && p.statusDetail === detail) return;
    const next = { ...p, status, statusDetail: detail };
    this.deps.store.upsertParticipant(next);
    this.deps.bus.emit({ type: 'participant.updated', participant: next });
  }

  private transcriptWriter(live: () => LiveSession | undefined, sessionId: string) {
    const dir = join(this.deps.transcriptsDir, sessionId);
    mkdirSync(dir, { recursive: true });
    return (direction: 'in' | 'out' | 'err', line: string) => {
      const runId = live()?.currentRun?.id ?? 'idle';
      try {
        appendFileSync(join(dir, `${runId}.jsonl`), `${JSON.stringify({ t: nowIso(), d: direction, l: redactSecrets(truncateEnd(line, 200_000)) })}\n`, 'utf8');
      } catch {
        /* transcripts are best effort */
      }
    };
  }

  private async getOrCreateLive(req: TurnRequest): Promise<LiveSession> {
    const { session, participant } = req;
    const workspaceKey = canonical(req.cwd);
    const storageKey = `${workspaceKey}#${req.access}`;
    const key = `${session.id}:${participant.id}:${storageKey}`;
    const providerInfo = this.deps.providers.info(participant.providerId);
    if (!providerInfo) throw new ProviderUnavailableError(`Unknown provider “${participant.providerId}”`, participant.providerId, 'unknown_provider');
    const config = providerInfo.config;
    if (!config.enabled) throw new ProviderUnavailableError(`${providerInfo.displayName} is disabled in Agent settings`, participant.providerId, 'disabled');
    const permissions = effectivePermissions(participant, req.access);
    const pack = session.settings.skillPack ? this.deps.skillPackDir?.(session.settings.skillPack) : undefined;
    const pluginDirs = pack ? [pack] : [];
    const fingerprint = JSON.stringify({ p: participant.providerId, m: participant.model, perm: permissions, c: config, col: req.collaboration, w: req.writableRoots, pd: pluginDirs });

    let live = this.live.get(key);
    if (live && live.fingerprint !== fingerprint && !live.agent.busy) {
      await this.disposeLive(live);
      live = undefined;
    }
    if (live) return live;

    const binary = await this.deps.providers.binary(participant.providerId);
    if (!binary) {
      throw new ProviderUnavailableError(`${providerInfo.displayName} is not installed. Install it from the Agents page.`, participant.providerId, 'not_installed');
    }
    if (providerInfo.auth.state === 'unauthenticated') {
      throw new ProviderUnavailableError(`${providerInfo.displayName} is not signed in. Use “Sign in” on the Agents page.`, participant.providerId, 'not_authenticated');
    }
    const manifest = this.deps.providers.manifest(participant.providerId)!;
    const driver = this.deps.providers.driverFor(participant.providerId)!;
    const resumeId = this.deps.store.getNativeSession(session.id, participant.id, storageKey);
    const mcpUrl = this.deps.mcpUrl();
    const token = mcpUrl ? this.deps.tokens.issue({ sessionId: session.id, participantId: participant.id, workspaceKey }) : undefined;
    let liveRef: LiveSession | undefined;
    const agent = await driver.createSession(manifest, {
      binary,
      config,
      cwd: req.cwd,
      model: participant.model,
      effort: config.effort,
      resumeId,
      instructions: req.instructions,
      agentHandle: participant.id,
      pluginDirs,
      mcp: token && mcpUrl ? { name: this.deps.mcpServerName, url: mcpUrl, token, toolTimeoutSec: this.deps.toolTimeoutSec() } : undefined,
      permissions,
      additionalDirectories: req.additionalDirectories ?? permissions.additionalDirectories,
      permissionHandler: (r) => {
        const l = liveRef;
        const current = this.deps.store.getSession(session.id) ?? session;
        const p = this.deps.store.getParticipant(session.id, participant.id) ?? participant;
        this.setParticipantStatus(session.id, participant.id, 'blocked', 'Waiting for approval');
        return this.deps.permissions
          .decide(
            {
              session: current,
              participant: { ...p, permissions: l?.permissions ?? permissions },
              runId: l?.currentRun?.id,
              taskId: l?.currentTask?.id,
              cwd: req.cwd,
              writableRoots: l?.writableRoots ?? req.writableRoots,
              readableRoots: l?.readableRoots ?? req.readableRoots,
            },
            r,
          )
          .finally(() => {
            if (l?.currentRun) this.setParticipantStatus(session.id, participant.id, 'working');
          });
      },
      logger: this.deps.log.child(`${participant.id}`),
      runDir: this.deps.runDir,
      transcript: this.transcriptWriter(() => liveRef, session.id),
      apiKey: config.apiKeyMode ? this.deps.providers.apiKey(participant.providerId) : undefined,
    });
    live = {
      key,
      sessionId: session.id,
      participantId: participant.id,
      providerId: participant.providerId,
      workspaceKey,
      storageKey,
      cwd: req.cwd,
      agent,
      token,
      fingerprint,
      permissions,
      writableRoots: req.access === 'rw' ? req.writableRoots : [],
      readableRoots: req.readableRoots,
      unsubscribe: () => undefined,
    };
    const created = live;
    liveRef = created;
    created.unsubscribe = agent.onEvent((e) => {
      if (e.type === 'session') this.deps.store.saveNativeSession(session.id, participant.id, participant.providerId, storageKey, e.nativeSessionId);
      created.onEvent?.(e);
    });
    this.live.set(key, created);
    return created;
  }

  async runTurn(req: TurnRequest): Promise<TurnOutcome> {
    const { session, participant, task } = req;
    const run: AgentRun = {
      id: newId('run'),
      sessionId: session.id,
      participantId: participant.id,
      providerId: participant.providerId,
      taskId: task?.id,
      cwd: req.cwd,
      status: 'starting',
      startedAt: nowIso(),
    };
    this.emitRun(run);
    this.activeRuns.set(run.id, { run });
    this.deps.onRunChanged(session.id);
    const abort = new AbortController();
    this.runAborts.set(run.id, abort);
    req.signal?.addEventListener('abort', () => abort.abort(), { once: true });
    this.setParticipantStatus(session.id, participant.id, 'waiting', 'Queued');
    let acquired = false;
    let live: LiveSession | undefined;
    let mapper: TimelineMapper | undefined;
    try {
      await this.deps.scheduler.acquire(run.id, session.id, participant.providerId, abort.signal);
      acquired = true;
      if (abort.signal.aborted) throw new Error('cancelled');
      live = await this.getOrCreateLive(req);
      // A stop that arrived while the agent process was starting must not let the turn begin.
      if (abort.signal.aborted) throw new Error('cancelled');
      this.activeRuns.set(run.id, { run, live });
      live.currentRun = run;
      live.currentTask = task;
      mapper = new TimelineMapper(this.deps, session.id, participant.id, run.id, task?.id, req.recipient);
      const m = mapper;
      const agent = live.agent;
      live.onEvent = (e) => {
        // A stop that raced the start of the turn (sent, not yet started) is re-applied once the turn starts.
        if (e.type === 'turn_started' && abort.signal.aborted) void agent.interrupt();
        m.handle(e);
      };
      run.status = 'running';
      run.nativeSessionId = live.agent.nativeSessionId;
      this.emitRun(run);
      this.setParticipantStatus(session.id, participant.id, 'working', task ? truncateEnd(task.title, 80) : undefined);
      if (abort.signal.aborted) throw new Error('cancelled');
      const result = await live.agent.send({ text: req.prompt, images: req.images });
      mapper.finish();
      run.status = result.status === 'completed' ? 'completed' : result.status === 'cancelled' ? 'cancelled' : 'failed';
      run.error = result.error;
      run.usage = { ...mapper.usage, ...(result.usage ?? {}) };
      run.finalText = result.text;
      run.nativeSessionId = result.nativeSessionId ?? live.agent.nativeSessionId;
      if (run.nativeSessionId) this.deps.store.saveNativeSession(session.id, participant.id, participant.providerId, live.storageKey, run.nativeSessionId);
      if (result.status === 'failed' && result.error && /not logged in|log in|login|authenticat|unauthori[sz]ed|401|expired/i.test(result.error)) {
        this.deps.providers.markAuthProblem(participant.providerId, result.error);
      }
      return { run, result };
    } catch (err) {
      const cancelled = abort.signal.aborted;
      const message = (err as Error).message;
      mapper?.finish();
      run.status = cancelled ? 'cancelled' : 'failed';
      run.error = cancelled ? 'Cancelled' : message;
      if (!cancelled) {
        const item = this.deps.store.appendTimeline({
          sessionId: session.id,
          kind: 'status',
          actor: participant.id,
          runId: run.id,
          taskId: task?.id,
          data: { kind: 'status', level: 'error', text: `${participant.displayName}: ${message}` },
        });
        this.deps.bus.emit({ type: 'timeline.upsert', item });
      }
      return { run, result: { status: cancelled ? 'cancelled' : 'failed', text: '', error: run.error } };
    } finally {
      this.runAborts.delete(run.id);
      if (acquired) this.deps.scheduler.release(run.id);
      if (live) {
        live.currentRun = undefined;
        live.currentTask = undefined;
        live.onEvent = undefined;
      }
      run.endedAt = nowIso();
      this.emitRun(run);
      this.activeRuns.delete(run.id);
      const stillBusy = this.isBusy(session.id, participant.id);
      this.setParticipantStatus(session.id, participant.id, run.status === 'failed' && !stillBusy ? 'error' : stillBusy ? 'working' : 'idle', run.status === 'failed' ? truncateEnd(run.error ?? '', 120) : undefined);
      this.deps.onRunChanged(session.id);
    }
  }

  /** Inject text into a running turn of this participant (where supported). */
  async steer(sessionId: string, participantId: string, text: string): Promise<boolean> {
    for (const live of this.live.values()) {
      if (live.sessionId === sessionId && live.participantId === participantId && live.agent.busy) {
        return live.agent.steer(text);
      }
    }
    return false;
  }

  async interruptRun(runId: string): Promise<void> {
    this.runAborts.get(runId)?.abort();
    const active = this.activeRuns.get(runId);
    if (active?.live) await active.live.agent.interrupt();
  }

  async interruptTask(taskId: string): Promise<void> {
    const runs = [...this.activeRuns.values()].filter((a) => a.run.taskId === taskId);
    await Promise.all(runs.map((a) => this.interruptRun(a.run.id)));
  }

  async interruptSession(sessionId: string): Promise<void> {
    const runs = [...this.activeRuns.values()].filter((a) => a.run.sessionId === sessionId);
    await Promise.all(runs.map((a) => this.interruptRun(a.run.id)));
  }

  private async disposeLive(live: LiveSession): Promise<void> {
    this.live.delete(live.key);
    live.unsubscribe();
    if (live.token) this.deps.tokens.revoke(live.token);
    try {
      await live.agent.dispose();
    } catch (err) {
      this.deps.log.warn('dispose failed', { err });
    }
  }

  async disposeSession(sessionId: string): Promise<void> {
    await this.interruptSession(sessionId);
    const lives = [...this.live.values()].filter((l) => l.sessionId === sessionId);
    await Promise.all(lives.map((l) => this.disposeLive(l)));
    this.deps.tokens.revokeSession(sessionId);
  }

  async disposeParticipant(sessionId: string, participantId: string): Promise<void> {
    const lives = [...this.live.values()].filter((l) => l.sessionId === sessionId && l.participantId === participantId);
    for (const l of lives) {
      if (l.agent.busy) await l.agent.interrupt();
      await this.disposeLive(l);
    }
  }

  liveCount(): number {
    return this.live.size;
  }

  async shutdown(): Promise<void> {
    const lives = [...this.live.values()];
    await Promise.all(
      lives.map(async (l) => {
        if (l.agent.busy) await Promise.race([l.agent.interrupt(), new Promise((r) => setTimeout(r, 3000))]);
        await this.disposeLive(l);
      }),
    );
  }
}
