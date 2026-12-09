import { join } from 'node:path';
import { afterAll, afterEach, describe, expect, it } from 'vitest';
import { DEFAULT_PERMISSIONS, type CollaborationMode, type RegisteredTool } from '@alien/shared';
import type { Engine } from '../src/engine.js';
import { CLI_ANYTHING_REVISION } from '../src/tools/registry.js';
import { cleanup, FIXTURES, initRepo, mockScript, startTestEngine, tempDir, waitFor } from './helpers.js';

const roots: string[] = [];
const engines: Engine[] = [];
afterAll(() => roots.forEach(cleanup));
afterEach(async () => {
  while (engines.length) await engines.pop()!.stop();
});

async function setup(mode: CollaborationMode = 'single', leadNetwork: 'ask' | 'deny' | 'allow' = 'ask') {
  const root = tempDir('tools');
  roots.push(root);
  const engine = await startTestEngine(join(root, 'data'));
  engines.push(engine);
  const projectDir = join(root, 'tool project');
  initRepo(projectDir, { 'README.md': '# demo\n', 'package.json': JSON.stringify({ name: 'demo', scripts: { hello: 'node -e "console.log(42)"' } }) });
  const project = await engine.projects.add(projectDir);
  const participants: { providerId: string; id: string; role: 'lead' | 'consultant'; permissions?: never }[] = [
    { providerId: 'mock', id: 'lead', role: 'lead', permissions: { ...DEFAULT_PERMISSIONS.lead, network: leadNetwork } as never },
  ];
  if (mode !== 'single') participants.push({ providerId: 'mock', id: 'helper', role: 'consultant' });
  const detail = await engine.sessions.create({ projectId: project.id, mode, participants });
  return { engine, project, session: detail.session };
}

/** Runs one lead turn that calls an MCP tool and echoes the result; returns the agent's final text. */
async function agentCalls(engine: Engine, sessionId: string, tool: string, args: Record<string, unknown>, onApproval?: (approvalId: string) => void): Promise<string> {
  const { taskId } = await engine.sessions.send(sessionId, mockScript([{ tool, args }, { say: 'RESULT: {{last}}' }]));
  if (onApproval) {
    const approval = await waitFor(() => engine.store.listApprovals(sessionId).find((a) => a.status === 'pending'), 15_000, 'approval');
    onApproval(approval.id);
  }
  await waitFor(() => ['completed', 'failed'].includes(engine.store.getTask(taskId!)?.status ?? ''), 20_000, 'turn');
  return (
    engine.store
      .listTimeline(sessionId)
      .filter((i) => i.data.kind === 'agent_output' && i.actor === 'lead')
      .map((i) => (i.data.kind === 'agent_output' ? i.data.text : ''))
      .pop() ?? ''
  );
}

async function addEchoTool(engine: Engine, network = false): Promise<RegisteredTool> {
  const t = (await engine.rpc('tools.addCustom', { name: network ? 'net-echo' : 'echo', description: 'Echo arguments', command: ['node', join(FIXTURES, 'echo-tool.mjs')], network })) as RegisteredTool;
  await expect(engine.rpc('tools.setEnabled', { toolId: t.id, enabled: true })).rejects.toThrow(/must pass validation/);
  const validated = (await engine.rpc('tools.validate', { toolId: t.id })) as RegisteredTool;
  expect(validated.validation?.ok).toBe(true);
  return (await engine.rpc('tools.setEnabled', { toolId: t.id, enabled: true })) as RegisteredTool;
}

describe('tool registry', () => {
  it('seeds built-ins, the curated graphify tool and the pinned CLI-Anything catalog, all inactive except read-only built-ins', async () => {
    const { engine } = await setup();
    const tools = (await engine.rpc('tools.list', {})) as RegisteredTool[];
    const catalog = tools.filter((t) => t.kind === 'cli_anything');
    expect(catalog).toHaveLength(79);
    expect(catalog.every((t) => !t.enabled && !t.installed)).toBe(true);
    const pinned = catalog.filter((t) => t.install);
    const deferred = catalog.filter((t) => !t.install && t.pinAtInstall);
    const blocked = catalog.filter((t) => !t.install && !t.pinAtInstall);
    expect(pinned.length + deferred.length + blocked.length).toBe(79);
    expect(blocked.every((t) => t.installBlockedReason)).toBe(true);
    // Only recipes that run shell commands or need a build toolchain stay blocked.
    expect(blocked.map((t) => t.id).sort()).toEqual(['cli-anything:clibrowser', 'cli-anything:sketch']);
    expect(deferred.every((t) => !t.installBlockedReason)).toBe(true);
    for (const t of pinned) {
      // Either the monorepo pinned to the snapshot revision, or an exact PyPI version — never an unpinned branch.
      expect(t.install!.spec.includes(`@${CLI_ANYTHING_REVISION}#subdirectory=`) || /==\d/.test(t.install!.spec)).toBe(true);
    }
    const graphify = tools.find((t) => t.id === 'curated:graphify')!;
    expect(graphify.install?.spec).toBe('graphifyy==0.9.128');
    expect(graphify.enabled).toBe(false);
    expect(tools.filter((t) => t.kind === 'builtin' && t.enabled).map((t) => t.id).sort()).toEqual(['builtin:git_diff', 'builtin:git_log', 'builtin:git_status', 'builtin:run_tests']);
    // A tool that is not installed can neither be enabled nor installed from an unpinned recipe.
    await expect(engine.rpc('tools.setEnabled', { toolId: pinned[0]!.id, enabled: true })).rejects.toThrow(/not installed/);
    await expect(engine.rpc('tools.install', { toolId: blocked[0]!.id })).rejects.toThrow(/will not run it/);
    // A third-party git recipe is pinned to the exact commit current at install time, and only then installable.
    const git = deferred.find((t) => t.pinAtInstall?.kind === 'git')!;
    await expect(engine.rpc('tools.install', { toolId: git.id })).rejects.toThrow(/no pinned install recipe/);
    const sha = 'a'.repeat(40);
    const resolved = await engine.tools.resolvePin(git.id, { gitHead: async () => sha, pypiLatest: async () => '1.0.0' });
    expect(resolved.install!.spec.startsWith('git+https://github.com/')).toBe(true);
    expect(resolved.install!.spec).toContain(`.git@${sha}`);
    expect(resolved.source?.pinnedRevision).toBe(sha);
    expect(engine.tools.installCommand(git.id).args.at(-1)).toBe(resolved.install!.spec);
    engine.tools.seed(); // refreshing the catalog keeps the resolved pin
    expect(engine.tools.get(git.id).install?.spec).toBe(resolved.install!.spec);
    await expect(engine.tools.resolvePin(git.id, { gitHead: async () => 'not-a-sha', pypiLatest: async () => '' })).rejects.toThrow(/Could not resolve/);
    expect(engine.tools.installCommand(pinned[0]!.id).args.slice(0, 3)).toEqual(['tool', 'install', '--force']);
    expect(engine.tools.uvEnv().UV_TOOL_DIR).toContain(join('data', 'tools'));
  });

  it('read-only built-ins run without approval in a single-agent session', async () => {
    const { engine, session } = await setup('single');
    const out = await agentCalls(engine, session.id, 'run_tool', { tool_id: 'builtin:git_status' });
    expect(out).toMatch(/RESULT: ## (main|master)/);
    expect(engine.store.listApprovals(session.id)).toHaveLength(0);
    const toolItems = engine.store.listTimeline(session.id).filter((i) => i.data.kind === 'tool' && i.data.toolName === 'git status');
    const last = toolItems.at(-1)?.data;
    expect(last?.kind === 'tool' ? last.status : undefined).toBe('completed');
  });

  it('rejects path tricks in built-in arguments', async () => {
    const { engine, session } = await setup('single');
    const out = await agentCalls(engine, session.id, 'run_tool', { tool_id: 'builtin:git_diff', args: { path: '../outside' } });
    expect(out).toContain('must be a path inside your workspace');
  });

  it('custom tools need validation, ask the user, and pass arguments without a shell', async () => {
    const { engine, project, session } = await setup('single');
    await addEchoTool(engine);
    const tricky = ['hello world', 'a&b|c', '$(whoami)', '%PATH%', '"quoted"'];
    const out = await agentCalls(engine, session.id, 'run_tool', { tool_id: 'custom:echo', args: { argv: tricky } }, (id) => engine.permissions.respond(id, 'allow_once'));
    const json = JSON.parse(out.slice(out.indexOf('{'))) as { argv: string[]; cwd: string };
    expect(json.argv).toEqual(tricky);
    expect(json.cwd.toLowerCase()).toBe(project.path.toLowerCase());
    const audit = engine.store.listAudit(50).filter((a) => a.action === 'tool.run');
    expect(audit).toHaveLength(1);
  });

  it('a denied approval stops the tool and tells the agent', async () => {
    const { engine, session } = await setup('single');
    await addEchoTool(engine);
    const out = await agentCalls(engine, session.id, 'run_tool', { tool_id: 'custom:echo', args: { argv: ['x'] } }, (id) => engine.permissions.respond(id, 'deny'));
    expect(out).toContain('The user did not allow running echo');
    expect(engine.store.listAudit(50).some((a) => a.action === 'tool.run')).toBe(false);
  });

  it('disabled tools are unavailable and network tools are hidden from agents with network denied', async () => {
    const { engine, session } = await setup('lead_workers', 'deny');
    await addEchoTool(engine, true);
    const listed = await agentCalls(engine, session.id, 'list_tools', {});
    expect(listed).toContain('builtin:git_status');
    expect(listed).not.toContain('custom:net-echo');
    expect(listed).not.toContain('project:npm_script');
    const out = await agentCalls(engine, session.id, 'run_tool', { tool_id: 'project:npm_script', args: { script: 'hello' } });
    expect(out).toContain('is not available');
  });

  it('npm scripts must exist in package.json', async () => {
    const { engine, session } = await setup('single');
    await engine.rpc('tools.setEnabled', { toolId: 'project:npm_script', enabled: true });
    const out = await agentCalls(engine, session.id, 'run_tool', { tool_id: 'project:npm_script', args: { script: 'deploy' } });
    expect(out).toContain('package.json has no script “deploy”. Available: hello');
  });
});

describe('external MCP servers', () => {
  it('validates a stdio server, enables tools one by one, keeps secrets out of the database, and runs with approval', async () => {
    const { engine, session } = await setup('single');
    const server = (await engine.rpc('tools.addMcpServer', {
      name: 'echo',
      description: 'Test server',
      transport: 'stdio',
      command: process.execPath,
      args: [join(FIXTURES, 'echo-mcp-server.mjs')],
      env: { ECHO_SECRET: 'super-secret-value-123' },
      network: false,
    })) as RegisteredTool;
    expect(server.id).toBe('mcp:echo');
    expect(server.mcp?.envNames).toEqual(['ECHO_SECRET']);
    // The secret value is in the credential store only, never in the tool row.
    const row = engine.db.raw.prepare('SELECT config FROM tools WHERE id = ?').get('mcp:echo') as { config: string };
    expect(row.config).not.toContain('super-secret-value-123');
    await expect(engine.rpc('tools.setEnabled', { toolId: 'mcp:echo', enabled: true })).rejects.toThrow(/must pass validation/);

    const validated = (await engine.rpc('tools.validate', { toolId: 'mcp:echo' })) as RegisteredTool;
    expect(validated.validation?.ok).toBe(true);
    expect(validated.mcp?.tools.map((t) => t.name).sort()).toEqual(['add', 'echo', 'fail']);
    expect(validated.mcp?.enabledTools).toEqual([]);
    await engine.rpc('tools.setEnabled', { toolId: 'mcp:echo', enabled: true });
    await engine.rpc('tools.setMcpToolEnabled', { toolId: 'mcp:echo', tool: 'echo', enabled: true });

    const listed = await agentCalls(engine, session.id, 'list_tools', {});
    expect(listed).toContain('mcp:echo/echo');
    expect(listed).not.toContain('mcp:echo/add'); // not enabled individually

    const out = await agentCalls(engine, session.id, 'run_tool', { tool_id: 'mcp:echo/echo', args: { text: 'hello' } }, (id) => engine.permissions.respond(id, 'allow_once'));
    expect(out).toContain('echo: hello (secret present, 22 chars)');
    const blocked = await agentCalls(engine, session.id, 'run_tool', { tool_id: 'mcp:echo/add', args: { a: 1, b: 2 } });
    expect(blocked).toContain('is not available');

    await engine.rpc('tools.remove', { toolId: 'mcp:echo' });
    expect(engine.credentials.get('mcp:mcp:echo:env:ECHO_SECRET')).toBeUndefined();
  });
});

describe('MCP server URLs', () => {
  it('accepts plain http only for a server on this machine, and never credentials in the URL', async () => {
    const { engine } = await setup('single');
    await expect(engine.rpc('tools.addMcpServer', { name: 'remote', description: 'x', transport: 'http', url: 'http://example.com/mcp', network: true })).rejects.toThrow(/must use https/);
    await expect(engine.rpc('tools.addMcpServer', { name: 'creds', description: 'x', transport: 'http', url: 'https://user:pw@example.com/mcp', network: true })).rejects.toThrow(/not in the URL/);
    const local = (await engine.rpc('tools.addMcpServer', { name: 'local', description: 'x', transport: 'http', url: 'http://127.0.0.1:9/mcp', network: false })) as RegisteredTool;
    expect(local.id).toBe('mcp:local');
    const secure = (await engine.rpc('tools.addMcpServer', { name: 'secure', description: 'x', transport: 'http', url: 'https://example.com/mcp', network: true })) as RegisteredTool;
    expect(secure.id).toBe('mcp:secure');
  });
});

describe('external MCP servers over HTTP', () => {
  it('validates a streamable HTTP server, sends its secret header, and runs an enabled tool with approval', async () => {
    const { createServer } = await import('node:http');
    const { NodeStreamableHTTPServerTransport } = await import('@modelcontextprotocol/node');
    const { McpServer } = await import('@modelcontextprotocol/server');
    const z = await import('zod');
    const TOKEN = 'http-secret-token-456';
    let unauthorized = 0;
    const http = createServer(async (req, res) => {
      if (req.headers.authorization !== `Bearer ${TOKEN}`) {
        unauthorized++;
        res.writeHead(401).end();
        return;
      }
      const chunks: Buffer[] = [];
      for await (const c of req) chunks.push(c as Buffer);
      const body = chunks.length ? JSON.parse(Buffer.concat(chunks).toString('utf8')) : undefined;
      const server = new McpServer({ name: 'http-echo', version: '1.0.0' });
      server.registerTool('shout', { description: 'Upper-case the text.', inputSchema: z.object({ text: z.string() }) }, async ({ text }) => ({ content: [{ type: 'text', text: text.toUpperCase() }] }));
      const transport = new NodeStreamableHTTPServerTransport({ sessionIdGenerator: undefined });
      res.on('close', () => {
        void transport.close();
        void server.close();
      });
      await server.connect(transport);
      await transport.handleRequest(req, res, body);
    });
    await new Promise<void>((r) => http.listen(0, '127.0.0.1', r));
    const port = (http.address() as { port: number }).port;
    try {
      const { engine, session } = await setup('single');
      const added = (await engine.rpc('tools.addMcpServer', {
        name: 'shouter',
        description: 'HTTP test server',
        transport: 'http',
        url: `http://127.0.0.1:${port}/mcp`,
        headers: { Authorization: `Bearer ${TOKEN}` },
        network: false,
      })) as RegisteredTool;
      const row = engine.db.raw.prepare('SELECT config FROM tools WHERE id = ?').get(added.id) as { config: string };
      expect(row.config).not.toContain(TOKEN); // the header value lives in the credential store only
      const validated = (await engine.rpc('tools.validate', { toolId: added.id })) as RegisteredTool;
      expect(validated.validation?.ok).toBe(true);
      expect(validated.mcp?.tools.map((t) => t.name)).toEqual(['shout']);
      await engine.rpc('tools.setEnabled', { toolId: added.id, enabled: true });
      await engine.rpc('tools.setMcpToolEnabled', { toolId: added.id, tool: 'shout', enabled: true });
      const out = await agentCalls(engine, session.id, 'run_tool', { tool_id: 'mcp:shouter/shout', args: { text: 'quiet please' } }, (id) => engine.permissions.respond(id, 'allow_once'));
      expect(out).toContain('QUIET PLEASE');
      expect(unauthorized).toBe(0); // every request carried the secret header
      await engine.rpc('tools.remove', { toolId: added.id });
      expect(engine.credentials.get('mcp:mcp:shouter:header:Authorization')).toBeUndefined();
    } finally {
      http.close();
    }
  });
});

describe('external MCP servers with OAuth sign-in', () => {
  it('signs in through the MCP authorization flow (discovery, registration, PKCE, loopback redirect) and keeps tokens out of the database', async () => {
    const { createServer } = await import('node:http');
    const { createHash } = await import('node:crypto');
    const { NodeStreamableHTTPServerTransport } = await import('@modelcontextprotocol/node');
    const { McpServer } = await import('@modelcontextprotocol/server');
    const z = await import('zod');
    let base = '';
    const codes = new Map<string, { challenge: string; redirect: string }>();
    const ACCESS = 'oauth-access-token-789';
    let registered = 0;
    const json = (res: import('node:http').ServerResponse, status: number, body: unknown) => {
      res.writeHead(status, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify(body));
    };
    const readBody = async (req: import('node:http').IncomingMessage) => {
      const chunks: Buffer[] = [];
      for await (const c of req) chunks.push(c as Buffer);
      return Buffer.concat(chunks).toString('utf8');
    };
    const http = createServer(async (req, res) => {
      const url = new URL(req.url ?? '/', base);
      if (url.pathname.startsWith('/.well-known/oauth-protected-resource')) return json(res, 200, { resource: `${base}/mcp`, authorization_servers: [base] });
      if (url.pathname === '/.well-known/oauth-authorization-server') {
        return json(res, 200, {
          issuer: base,
          authorization_endpoint: `${base}/authorize`,
          token_endpoint: `${base}/token`,
          registration_endpoint: `${base}/register`,
          response_types_supported: ['code'],
          grant_types_supported: ['authorization_code', 'refresh_token'],
          code_challenge_methods_supported: ['S256'],
          token_endpoint_auth_methods_supported: ['none'],
          authorization_response_iss_parameter_supported: true,
        });
      }
      if (url.pathname === '/register' && req.method === 'POST') {
        registered++;
        const meta = JSON.parse(await readBody(req));
        return json(res, 201, { ...meta, client_id: 'alien-test-client', client_id_issued_at: Math.floor(Date.now() / 1000) });
      }
      if (url.pathname === '/authorize') {
        // The "browser" lands here; the user approves at once.
        const code = `code-${codes.size + 1}`;
        codes.set(code, { challenge: url.searchParams.get('code_challenge') ?? '', redirect: url.searchParams.get('redirect_uri') ?? '' });
        const back = new URL(url.searchParams.get('redirect_uri')!);
        back.searchParams.set('code', code);
        back.searchParams.set('state', url.searchParams.get('state') ?? '');
        back.searchParams.set('iss', base);
        res.writeHead(302, { Location: back.toString() });
        return res.end();
      }
      if (url.pathname === '/token' && req.method === 'POST') {
        const form = new URLSearchParams(await readBody(req));
        const entry = codes.get(form.get('code') ?? '');
        const verifier = form.get('code_verifier') ?? '';
        const challenge = createHash('sha256').update(verifier).digest('base64url');
        if (!entry || entry.challenge !== challenge || entry.redirect !== form.get('redirect_uri')) return json(res, 400, { error: 'invalid_grant' });
        return json(res, 200, { access_token: ACCESS, token_type: 'Bearer', expires_in: 3600, refresh_token: 'refresh-1' });
      }
      if (url.pathname === '/mcp') {
        if (req.headers.authorization !== `Bearer ${ACCESS}`) {
          res.writeHead(401, { 'WWW-Authenticate': `Bearer resource_metadata="${base}/.well-known/oauth-protected-resource/mcp"` });
          return res.end();
        }
        const raw = await readBody(req);
        const server = new McpServer({ name: 'oauth-mcp', version: '1.0.0' });
        server.registerTool('whoami', { description: 'Who is signed in.', inputSchema: z.object({}) }, async () => ({ content: [{ type: 'text', text: 'signed in as test-user' }] }));
        const transport = new NodeStreamableHTTPServerTransport({ sessionIdGenerator: undefined });
        res.on('close', () => {
          void transport.close();
          void server.close();
        });
        await server.connect(transport);
        return transport.handleRequest(req, res, raw ? JSON.parse(raw) : undefined);
      }
      res.writeHead(404).end();
    });
    await new Promise<void>((r) => http.listen(0, '127.0.0.1', r));
    base = `http://127.0.0.1:${(http.address() as { port: number }).port}`;
    try {
      const { engine, session } = await setup('single');
      // The "browser": follows the sign-in page, which redirects back to the app's loopback callback.
      const opened: string[] = [];
      engine.bus.subscribe((e) => {
        if (e.type !== 'tool.oauth') return;
        opened.push(e.url);
        void (async () => {
          const approve = await fetch(e.url, { redirect: 'manual' });
          await fetch(approve.headers.get('location')!);
        })();
      });
      const added = (await engine.rpc('tools.addMcpServer', { name: 'remote', description: 'OAuth test server', transport: 'http', url: `${base}/mcp`, network: true, oauth: true })) as RegisteredTool;
      expect(added.mcp?.oauth?.port).toBeGreaterThan(0);
      const before = (await engine.rpc('tools.validate', { toolId: added.id })) as RegisteredTool;
      expect(before.validation?.ok).toBe(false);
      expect(before.validation?.message).toMatch(/Not signed in/);
      expect(opened).toEqual([]); // validation never opens a browser by itself

      const signed = (await engine.rpc('tools.mcpSignIn', { toolId: added.id })) as RegisteredTool;
      expect(opened).toHaveLength(1);
      expect(new URL(opened[0]!).searchParams.get('code_challenge_method')).toBe('S256');
      expect(registered).toBe(1);
      expect(signed.mcp?.oauth?.signedInAt).toBeTruthy();
      expect(signed.validation?.ok).toBe(true);
      expect(signed.mcp?.tools.map((t) => t.name)).toEqual(['whoami']);
      const row = engine.db.raw.prepare('SELECT config FROM tools WHERE id = ?').get(added.id) as { config: string };
      expect(row.config).not.toContain(ACCESS);
      expect(engine.credentials.get('mcp:mcp:remote:oauth:tokens')).toContain(ACCESS);

      await engine.rpc('tools.setEnabled', { toolId: added.id, enabled: true });
      await engine.rpc('tools.setMcpToolEnabled', { toolId: added.id, tool: 'whoami', enabled: true });
      const out = await agentCalls(engine, session.id, 'run_tool', { tool_id: 'mcp:remote/whoami', args: {} }, (id) => engine.permissions.respond(id, 'allow_once'));
      expect(out).toContain('signed in as test-user');

      const out2 = (await engine.rpc('tools.mcpSignOut', { toolId: added.id })) as RegisteredTool;
      expect(out2.enabled).toBe(false);
      expect(engine.credentials.get('mcp:mcp:remote:oauth:tokens')).toBeUndefined();
      await engine.rpc('tools.remove', { toolId: added.id });
    } finally {
      http.close();
    }
  });
});
