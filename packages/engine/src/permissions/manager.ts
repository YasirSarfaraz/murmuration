import { newId, nowIso, truncateEnd, type ApprovalDecision, type ApprovalRequest, type Participant, type Session } from '@alien/shared';
import type { EventBus } from '../events/bus.js';
import type { Logger } from '../observability/logger.js';
import type { Store } from '../persistence/store.js';
import type { NativePermissionRequest, PermissionDecision } from '../providers/types.js';
import { evaluatePolicy, grantKey, type PolicyContext } from './policy.js';

interface PendingApproval {
  resolve: (decision: ApprovalDecision, reason?: string) => void;
  timer: NodeJS.Timeout;
  sessionId: string;
}

export interface PermissionRequestContext extends PolicyContext {
  session: Session;
  participant: Participant;
  runId?: string;
  taskId?: string;
}

/**
 * Central decision point for every native permission request from every provider.
 * Policy verdicts are applied directly; "ask" verdicts become persisted approval requests shown in the UI.
 */
export class PermissionManager {
  private readonly grants = new Map<string, Set<string>>();
  private readonly pending = new Map<string, PendingApproval>();
  /** Approval requests auto-expire (deny) after this long. */
  approvalTimeoutMs = 30 * 60 * 1000;

  constructor(
    private readonly store: Store,
    private readonly bus: EventBus,
    private readonly log: Logger,
    private readonly hooks: { onApprovalChanged?: (approval: ApprovalRequest) => void } = {},
  ) {}

  private grantsFor(sessionId: string, participantId: string): Set<string> {
    const key = `${sessionId}:${participantId}`;
    let set = this.grants.get(key);
    if (!set) {
      set = new Set();
      this.grants.set(key, set);
    }
    return set;
  }

  async decide(ctx: PermissionRequestContext, req: NativePermissionRequest): Promise<PermissionDecision> {
    const policy = evaluatePolicy(ctx.participant.permissions, req, ctx);
    const target = req.command ?? req.paths.join(', ');
    if (policy.verdict === 'allow') {
      if (policy.risk !== 'low') this.store.audit(ctx.participant.id, 'permission.auto_allow', target, { kind: req.kind, reason: policy.reason });
      return { behavior: 'allow', scope: 'once' };
    }
    if (policy.verdict === 'deny') {
      this.store.audit(ctx.participant.id, 'permission.policy_deny', target, { kind: req.kind, reason: policy.reason, sessionId: ctx.session.id });
      const item = this.store.appendTimeline({
        sessionId: ctx.session.id,
        kind: 'status',
        actor: 'system',
        runId: ctx.runId,
        taskId: ctx.taskId,
        data: { kind: 'status', level: 'warning', text: `Blocked ${ctx.participant.displayName}: ${req.title} — ${policy.reason}` },
      });
      this.bus.emit({ type: 'timeline.upsert', item });
      return { behavior: 'deny', scope: 'once', message: `Blocked by Murmuration policy: ${policy.reason}.` };
    }
    const key = grantKey(req);
    if (policy.risk !== 'high' && this.grantsFor(ctx.session.id, ctx.participant.id).has(key)) {
      return { behavior: 'allow', scope: 'session' };
    }
    const decision = await this.ask(ctx, req, policy.reason, policy.risk);
    if (decision === 'allow_session') this.grantsFor(ctx.session.id, ctx.participant.id).add(key);
    return decision === 'deny'
      ? { behavior: 'deny', scope: 'once', message: 'The user denied this request.' }
      : { behavior: 'allow', scope: decision === 'allow_session' ? 'session' : 'once' };
  }

  private ask(ctx: PermissionRequestContext, req: NativePermissionRequest, reason: string, risk: ApprovalRequest['risk']): Promise<ApprovalDecision> {
    const approval: ApprovalRequest = {
      id: newId('apr'),
      sessionId: ctx.session.id,
      participantId: ctx.participant.id,
      runId: ctx.runId,
      kind: req.kind,
      title: truncateEnd(req.title, 200),
      details: truncateEnd(req.details, 4000),
      command: req.command,
      paths: req.paths,
      risk,
      status: 'pending',
      options: req.sessionScopeAvailable && risk !== 'high' ? ['allow_once', 'allow_session', 'deny'] : ['allow_once', 'deny'],
      reason,
      createdAt: nowIso(),
    };
    this.store.upsertApproval(approval);
    const item = this.store.appendTimeline({
      sessionId: ctx.session.id,
      kind: 'approval',
      actor: ctx.participant.id,
      runId: ctx.runId,
      taskId: ctx.taskId,
      approvalId: approval.id,
      data: { kind: 'approval', approval },
    });
    this.bus.emit({ type: 'timeline.upsert', item });
    this.bus.emit({ type: 'approval.updated', approval });
    this.hooks.onApprovalChanged?.(approval);
    this.log.info('approval requested', { approvalId: approval.id, kind: req.kind, participant: ctx.participant.id, risk });
    return new Promise<ApprovalDecision>((resolve) => {
      const timer = setTimeout(() => this.resolveApproval(approval.id, 'deny', 'expired', 'Approval timed out'), this.approvalTimeoutMs);
      timer.unref();
      this.pending.set(approval.id, { resolve: (d) => resolve(d), timer, sessionId: ctx.session.id });
    });
  }

  respond(approvalId: string, decision: ApprovalDecision, reason?: string, actor = 'user'): ApprovalRequest {
    const approval = this.store.getApproval(approvalId);
    if (!approval) throw new Error('Approval not found');
    if (approval.status !== 'pending') return approval;
    if (decision === 'allow_session' && !approval.options.includes('allow_session')) decision = 'allow_once';
    return this.resolveApproval(approvalId, decision, decision === 'deny' ? 'denied' : 'approved', reason, actor)!;
  }

  private resolveApproval(
    approvalId: string,
    decision: ApprovalDecision,
    status: ApprovalRequest['status'],
    reason?: string,
    actor = 'system',
  ): ApprovalRequest | undefined {
    const approval = this.store.getApproval(approvalId);
    if (!approval || approval.status !== 'pending') return approval;
    const updated: ApprovalRequest = { ...approval, status, decision, reason: reason ?? approval.reason, decidedAt: nowIso() };
    this.store.upsertApproval(updated);
    this.store.audit(actor, `approval.${status}`, approval.command ?? approval.title, { approvalId, decision, kind: approval.kind, sessionId: approval.sessionId });
    const item = this.store.findTimelineByApproval(approvalId);
    if (item) {
      const next = this.store.updateTimelineData(item.id, { kind: 'approval', approval: updated });
      if (next) this.bus.emit({ type: 'timeline.upsert', item: next });
    }
    this.bus.emit({ type: 'approval.updated', approval: updated });
    this.hooks.onApprovalChanged?.(updated);
    const pending = this.pending.get(approvalId);
    if (pending) {
      clearTimeout(pending.timer);
      this.pending.delete(approvalId);
      pending.resolve(decision, reason);
    }
    return updated;
  }

  /** Deny every pending approval of a session (stop/cancel). */
  cancelSession(sessionId: string, reason = 'Session stopped'): void {
    for (const [id, p] of this.pending) {
      if (p.sessionId === sessionId) this.resolveApproval(id, 'deny', 'denied', reason);
    }
  }

  /** Deny every pending approval (engine shutdown) so blocked agent turns can finish. */
  cancelAll(reason = 'Engine shutting down'): void {
    for (const id of [...this.pending.keys()]) this.resolveApproval(id, 'deny', 'expired', reason);
  }

  /** Mark approvals left pending by a previous engine process as expired. */
  expireStale(): void {
    for (const a of this.store.listApprovals(undefined, 'pending')) {
      if (!this.pending.has(a.id)) this.resolveApproval(a.id, 'deny', 'expired', 'Engine restarted before a decision was made');
    }
  }

  pendingCount(sessionId?: string): number {
    if (!sessionId) return this.pending.size;
    let n = 0;
    for (const p of this.pending.values()) if (p.sessionId === sessionId) n++;
    return n;
  }

  clearGrants(sessionId: string): void {
    for (const key of [...this.grants.keys()]) if (key.startsWith(`${sessionId}:`)) this.grants.delete(key);
  }
}
