import { randomUUID } from 'node:crypto';
import { createServer, type Server } from 'node:http';
import type { OAuthClientMetadata, OAuthClientProvider, OAuthDiscoveryState, OAuthTokens } from '@modelcontextprotocol/client';
import type { CredentialStore } from '../platform/credentials.js';

/**
 * OAuth sign-in for remote MCP servers, as defined by the MCP authorization spec (OAuth 2.1 + PKCE, dynamic client
 * registration, loopback redirect for native apps). The user signs in on the server's own page in their browser;
 * Murmuration receives only the authorization code on `http://127.0.0.1:<port>/callback` and exchanges it with the SDK.
 * Client registration, tokens and discovery state are kept in Windows Credential Manager (scoped to this profile),
 * never in the database or logs.
 */

export const mcpOAuthKey = (serverId: string, part: 'client' | 'tokens' | 'discovery') => `mcp:${serverId}:oauth:${part}`;
export const MCP_OAUTH_PARTS = ['client', 'tokens', 'discovery'] as const;

export class StoredOAuthProvider implements OAuthClientProvider {
  lastState?: string;
  private verifier?: string;
  /** Set when the SDK wanted to send the user to the sign-in page. */
  redirectRequested = false;

  constructor(
    private readonly secrets: CredentialStore,
    private readonly serverId: string,
    private readonly port: number,
    private readonly onRedirect?: (url: URL) => void,
  ) {}

  get redirectUrl(): string {
    return `http://127.0.0.1:${this.port}/callback`;
  }

  get clientMetadata(): OAuthClientMetadata {
    return {
      client_name: 'Murmuration',
      redirect_uris: [this.redirectUrl],
      grant_types: ['authorization_code', 'refresh_token'],
      response_types: ['code'],
      token_endpoint_auth_method: 'none',
      application_type: 'native',
    } as OAuthClientMetadata;
  }

  private read<T>(part: 'client' | 'tokens' | 'discovery'): T | undefined {
    const raw = this.secrets.get(mcpOAuthKey(this.serverId, part));
    if (!raw) return undefined;
    try {
      return JSON.parse(raw) as T;
    } catch {
      return undefined;
    }
  }

  private write(part: 'client' | 'tokens' | 'discovery', value: unknown): void {
    this.secrets.set(mcpOAuthKey(this.serverId, part), JSON.stringify(value));
  }

  // The SDK stamps an issuer on what it saves; round-tripping the blob unchanged keeps credentials tied to their server.
  clientInformation() {
    return this.read<ReturnType<OAuthClientProvider['clientInformation']> & object>('client');
  }
  saveClientInformation(info: unknown): void {
    this.write('client', info);
  }
  tokens() {
    return this.read<OAuthTokens>('tokens');
  }
  saveTokens(tokens: unknown): void {
    this.write('tokens', tokens);
  }
  discoveryState() {
    return this.read<OAuthDiscoveryState>('discovery');
  }
  saveDiscoveryState(state: OAuthDiscoveryState): void {
    this.write('discovery', state);
  }
  state(): string {
    this.lastState = randomUUID();
    return this.lastState;
  }
  redirectToAuthorization(url: URL): void {
    this.redirectRequested = true;
    this.onRedirect?.(url);
  }
  saveCodeVerifier(verifier: string): void {
    this.verifier = verifier;
  }
  codeVerifier(): string {
    if (!this.verifier) throw new Error('The sign-in was not started from this app.');
    return this.verifier;
  }
  invalidateCredentials(scope: 'all' | 'client' | 'tokens' | 'verifier' | 'discovery'): void {
    if (scope === 'all' || scope === 'client') this.secrets.delete(mcpOAuthKey(this.serverId, 'client'));
    if (scope === 'all' || scope === 'tokens') this.secrets.delete(mcpOAuthKey(this.serverId, 'tokens'));
    if (scope === 'all' || scope === 'discovery') this.secrets.delete(mcpOAuthKey(this.serverId, 'discovery'));
    if (scope === 'all' || scope === 'verifier') this.verifier = undefined;
  }
}

/** A one-shot loopback listener for the OAuth redirect. Only `/callback` is answered; the page contains no script. */
export async function listenForCallback(port: number): Promise<{ wait: Promise<URLSearchParams>; close: () => void }> {
  let resolve!: (p: URLSearchParams) => void;
  const wait = new Promise<URLSearchParams>((r) => (resolve = r));
  const server: Server = createServer((req, res) => {
    const url = new URL(req.url ?? '/', 'http://127.0.0.1');
    if (url.pathname !== '/callback') {
      res.writeHead(404).end();
      return;
    }
    const failed = url.searchParams.get('error');
    res.writeHead(failed ? 400 : 200, { 'Content-Type': 'text/html; charset=utf-8', 'Content-Security-Policy': "default-src 'none'; style-src 'unsafe-inline'" });
    res.end(
      `<!doctype html><meta charset="utf-8"><title>Murmuration</title><body style="font:15px system-ui;padding:40px">${
        failed ? 'Sign-in was not completed. You can close this tab and try again from Murmuration.' : 'Signed in. You can close this tab and return to Murmuration.'
      }</body>`,
    );
    resolve(url.searchParams);
  });
  await new Promise<void>((ok, fail) => {
    server.once('error', fail);
    server.listen(port, '127.0.0.1', () => ok());
  });
  return { wait, close: () => server.close() };
}

/** A free loopback port for a new server's redirect URI (it is registered with the server, so it stays fixed). */
export async function freeLoopbackPort(): Promise<number> {
  const server = createServer();
  await new Promise<void>((ok) => server.listen(0, '127.0.0.1', () => ok()));
  const port = (server.address() as { port: number }).port;
  await new Promise<void>((ok) => server.close(() => ok()));
  return port;
}
