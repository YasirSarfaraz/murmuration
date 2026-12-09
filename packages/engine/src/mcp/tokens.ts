import { timingSafeEqual } from 'node:crypto';
import { newSecretToken } from '@alien/shared';

/** What an MCP bearer token is bound to. Caller identity is always taken from here, never from tool arguments. */
export interface McpBinding {
  sessionId: string;
  participantId: string;
  workspaceKey: string;
  issuedAt: number;
}

export class McpTokenHub {
  private readonly tokens = new Map<string, McpBinding>();

  issue(binding: Omit<McpBinding, 'issuedAt'>): string {
    const token = newSecretToken();
    this.tokens.set(token, { ...binding, issuedAt: Date.now() });
    return token;
  }

  revoke(token: string): void {
    this.tokens.delete(token);
  }

  revokeSession(sessionId: string): void {
    for (const [t, b] of this.tokens) if (b.sessionId === sessionId) this.tokens.delete(t);
  }

  /** Constant-time lookup of a presented token. */
  resolve(presented: string | undefined): McpBinding | undefined {
    if (!presented || presented.length !== 64) return undefined;
    const p = Buffer.from(presented);
    for (const [token, binding] of this.tokens) {
      const t = Buffer.from(token);
      if (t.length === p.length && timingSafeEqual(t, p)) return binding;
    }
    return undefined;
  }

  size(): number {
    return this.tokens.size;
  }
}
