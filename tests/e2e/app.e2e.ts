import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import AxeBuilder from '@axe-core/playwright';
import { _electron as electron, expect, test, type ElectronApplication, type Page } from '@playwright/test';

const ROOT = resolve(import.meta.dirname, '..', '..');
const APP_DIR = join(ROOT, 'apps', 'desktop');
const SHOTS = join(ROOT, 'tests', 'e2e', '.artifacts', 'screenshots');
mkdirSync(SHOTS, { recursive: true });

const base = mkdtempSync(join(tmpdir(), 'alien e2e '));
const userData = join(base, 'profile');
const repo = join(base, 'demo repo');

function makeRepo(): void {
  mkdirSync(join(repo, 'src'), { recursive: true });
  writeFileSync(join(repo, 'README.md'), '# demo\n');
  writeFileSync(join(repo, 'src', 'app.ts'), 'export const answer = 42;\n');
  const git = (...args: string[]) => execFileSync('git', args, { cwd: repo, stdio: 'pipe' });
  git('init', '-b', 'main');
  git('add', '-A');
  git('-c', 'user.name=E2E', '-c', 'user.email=e2e@example.com', 'commit', '-m', 'initial');
}

/** ALIEN_E2E_EXE runs the same suite against a packaged build (e.g. release/<version>/win-unpacked/Murmuration.exe). */
const PACKAGED_EXE = process.env.ALIEN_E2E_EXE;

async function launch(): Promise<{ app: ElectronApplication; page: Page }> {
  const electronPath = (await import('electron')).default as unknown as string;
  const app = await electron.launch({
    executablePath: PACKAGED_EXE ?? electronPath,
    args: PACKAGED_EXE ? [] : [APP_DIR],
    env: { ...process.env, ALIEN_USER_DATA_DIR: userData, ALIEN_E2E: '1', ALIEN_LOG_LEVEL: 'warn' },
  });
  const page = await app.firstWindow();
  await page.setViewportSize({ width: 1440, height: 900 }).catch(() => undefined);
  return { app, page };
}

type TestApi = { rpc: (method: string, params: unknown) => Promise<unknown> };
const rpc = <T>(page: Page, method: string, params: unknown) =>
  page.evaluate(([m, p]) => (window as unknown as { __alienTest: TestApi }).__alienTest.rpc(m as string, p) as Promise<unknown>, [method, params] as const) as Promise<T>;

const mock = (steps: unknown[]) => '```mock\n' + JSON.stringify({ steps }) + '\n```';
/** A script for one participant only (by handle), so several agents in one goal each follow their own steps. */
const script = (handle: string, steps: unknown[]) => '```mock:' + handle + '\n' + JSON.stringify({ steps }) + '\n```';
const ECHO_MCP = join(ROOT, 'packages', 'engine', 'test', 'fixtures', 'echo-mcp-server.mjs');
const PNG_1PX = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==';

let sessionId = '';

test.describe.serial('Murmuration desktop app', () => {
  test.beforeAll(() => makeRepo());

  test('starts the engine, renders the dashboard and detects agents', async () => {
    const { app, page } = await launch();
    await expect(page.getByTestId('dashboard')).toBeVisible();
    await expect(page.getByText('Engine', { exact: true })).toBeVisible();
    await page.waitForTimeout(2200); // let the staggered spring intro settle
    await page.screenshot({ path: join(SHOTS, '01-dashboard.png') });
    await page.evaluate(() => (window as unknown as { __alienTest: { state: () => { applyTheme: (t: string) => Promise<void> } } }).__alienTest.state().applyTheme('light'));
    await page.waitForTimeout(900);
    await page.screenshot({ path: join(SHOTS, '01b-dashboard-light.png') });
    await page.evaluate(() => (window as unknown as { __alienTest: { state: () => { applyTheme: (t: string) => Promise<void> } } }).__alienTest.state().applyTheme('dark'));

    await page.getByRole('button', { name: 'Agents' }).first().click();
    await expect(page.getByRole('heading', { name: 'Agents' })).toBeVisible();
    await expect(page.getByText('Claude Code', { exact: true }).first()).toBeVisible();
    await expect(page.getByText('Codex', { exact: true }).first()).toBeVisible();
    // Real provider detection runs at startup; wait until the Claude card reports a state.
    await expect(page.getByText(/Signed in|Not signed in|Not installed/).first()).toBeVisible({ timeout: 90_000 });
    await page.screenshot({ path: join(SHOTS, '02-agents.png'), fullPage: true });

    // Native modules: a ConPTY terminal (node-pty) runs a command and streams its output back.
    const term = await rpc<{ id: string }>(page, 'terminals.create', { profileId: 'cmd' });
    await rpc(page, 'terminals.write', { terminalId: term.id, data: 'echo alien-pty-ok\r' });
    await expect.poll(async () => JSON.stringify(await rpc(page, 'terminals.buffer', { terminalId: term.id })), { timeout: 15_000 }).toContain('alien-pty-ok');
    await rpc(page, 'terminals.kill', { terminalId: term.id });
    // Native modules: the keyring binding loaded, so optional secrets go to Windows Credential Manager.
    expect((await rpc<{ credentialStore: string }>(page, 'diagnostics.get', {})).credentialStore).toBe('windows-credential-manager');
    await app.close();
  });

  test('runs a multi-agent session with mock agents through the UI', async () => {
    const { app, page } = await launch();
    await expect(page.getByTestId('dashboard')).toBeVisible();
    await rpc(page, 'providers.configure', { providerId: 'mock', patch: { enabled: true, env: { ALIEN_MOCK_FAST: '1' } } });
    const project = await rpc<{ id: string }>(page, 'projects.add', { path: repo });
    const detail = await rpc<{ session: { id: string } }>(page, 'sessions.create', {
      projectId: project.id,
      title: 'E2E collaboration',
      mode: 'lead_workers',
      participants: [
        { providerId: 'mock', id: 'lead', role: 'lead' },
        { providerId: 'mock', id: 'helper', role: 'consultant' },
      ],
    });
    sessionId = detail.session.id;
    await page.getByText('E2E collaboration').first().click();

    const composer = page.getByPlaceholder(/Message /);
    await composer.fill(mock([{ say: 'Working on it; consulting helper.' }, { tool: 'ask_agent', args: { agent: 'helper', question: 'Is answer = 42 correct?' } }, { say: 'Final: helper replied — {{last}}' }]));
    await composer.press('Enter');

    await expect(page.getByText('Consultation').first()).toBeVisible();
    await expect(page.getByText(/Final: helper replied/).first()).toBeVisible();
    await expect(page.getByText(/answering Mock Agent|answering lead/i).first()).toBeVisible();
    await page.screenshot({ path: join(SHOTS, '03-session.png') });

    // Agent communication panel: only inter-agent traffic, with a who-talked-to-whom summary.
    await page.getByRole('tab', { name: /Agent traffic/ }).click();
    await expect(page.getByText('No agent-to-agent messages yet')).toHaveCount(0);
    await expect(page.locator('.card').filter({ hasText: 'Consultation' }).filter({ hasText: 'helper' }).first()).toBeVisible();
    await page.waitForTimeout(700);
    await page.screenshot({ path: join(SHOTS, '03b-agent-traffic.png') });
    await page.getByRole('tab', { name: 'Timeline' }).click();

    // Approval flow: a destructive command must be approved in the UI.
    await composer.fill(mock([{ permission: { kind: 'command', command: 'git push origin main' } }, { say: 'push was {{last}}' }]));
    await composer.press('Enter');
    await expect(page.getByText('Approval needed').first()).toBeVisible();
    await page.screenshot({ path: join(SHOTS, '04-approval.png') });
    await page.getByRole('button', { name: 'Deny' }).first().click();
    await expect(page.getByText('push was denied').first()).toBeVisible();
    await app.close();
  });

  test('keeps the session history after a restart', async () => {
    const { app, page } = await launch();
    await expect(page.getByText('E2E collaboration').first()).toBeVisible();
    await page.getByText('E2E collaboration').first().click();
    await expect(page.getByText(/Final: helper replied/).first()).toBeVisible();
    await expect(page.getByText('push was denied').first()).toBeVisible();
    const timeline = await rpc<unknown[]>(page, 'sessions.timeline', { sessionId });
    expect(timeline.length).toBeGreaterThan(8);
    await page.getByRole('button', { name: 'Code review' }).first().click();
    await expect(page.getByRole('heading', { name: 'Code review' })).toBeVisible();
    await page.screenshot({ path: join(SHOTS, '05-review.png') });
    await app.close();
  });

  test('builds a workflow and runs review mode with two agents', async () => {
    const { app, page } = await launch();
    await expect(page.getByTestId('dashboard')).toBeVisible();

    // Workflow builder: templates are listed and read-only; duplicating one creates an editable, saved copy.
    await page.getByRole('button', { name: 'Workflows' }).first().click();
    await expect(page.getByTestId('workflows-page')).toBeVisible();
    await page.getByRole('button', { name: /Plan → build → verify → review/ }).first().click();
    await page.locator('.react-flow__node').filter({ hasText: 'Implement' }).first().click();
    await expect(page.getByText('Verification commands')).toBeVisible();
    await page.waitForTimeout(500);
    await page.screenshot({ path: join(SHOTS, '06-workflows.png') });
    await page.getByRole('button', { name: 'Duplicate' }).click();
    await page.getByRole('button', { name: 'Save' }).click();
    await expect(page.getByText('Plan → build → verify → review (copy)').first()).toBeVisible();
    const saved = await rpc<{ name: string; builtin: boolean }[]>(page, 'workflows.list', {});
    expect(saved.some((w) => w.name === 'Plan → build → verify → review (copy)' && !w.builtin)).toBe(true);

    // Review mode: one message starts implement → independent review; the reviewer's verdict decides.
    await rpc(page, 'providers.configure', { providerId: 'mock', patch: { enabled: true, env: { ALIEN_MOCK_FAST: '1' } } });
    const projects = await rpc<{ id: string }[]>(page, 'projects.list', {});
    const project = projects[0] ?? (await rpc<{ id: string }>(page, 'projects.add', { path: repo }));
    const detail = await rpc<{ session: { id: string } }>(page, 'sessions.create', {
      projectId: project.id,
      title: 'E2E review mode',
      mode: 'review',
      participants: [
        { providerId: 'mock', id: 'lead', role: 'lead' },
        { providerId: 'mock', id: 'reviewer', role: 'reviewer' },
      ],
    });
    await page.getByRole('button', { name: 'Dashboard' }).first().click();
    await page.getByText('E2E review mode').first().click();
    const fence = (who: string, steps: unknown[]) => '```mock:' + who + '\n' + JSON.stringify({ steps }) + '\n```';
    const composer = page.getByPlaceholder(/Message |Describe/);
    await composer.fill(
      ['Add input validation to app.ts', fence('lead', [{ say: 'Validated inputs in app.ts.\n<SUMMARY>Added validation.</SUMMARY>' }]), fence('reviewer', [{ say: 'The validation is correct.\nVERDICT: APPROVE' }])].join('\n'),
    );
    await composer.press('Enter');
    await expect(page.getByText('All reviewers approved the change.').first()).toBeVisible({ timeout: 30_000 });
    const tasks = await rpc<{ title: string; status: string }[]>(page, 'tasks.list', { sessionId: detail.session.id });
    expect(tasks.map((t) => t.title)).toEqual(['Implement', 'Review (round 1)']);
    await page.waitForTimeout(400);
    await page.screenshot({ path: join(SHOTS, '07-review-mode.png') });
    await app.close();
  });

  test('tool registry: pinned catalog, built-ins and per-tool enabling', async () => {
    const { app, page } = await launch();
    await expect(page.getByTestId('dashboard')).toBeVisible();
    await page.getByRole('button', { name: 'Tools' }).first().click();
    await expect(page.getByTestId('tools-page')).toBeVisible();
    await expect(page.getByText('CLI-Anything catalog')).toBeVisible();
    await expect(page.getByText('git status', { exact: true })).toBeVisible();
    // Nothing from the catalog is installed or enabled by default.
    const tools = await rpc<{ id: string; kind: string; enabled: boolean; installed: boolean }[]>(page, 'tools.list', {});
    expect(tools.filter((t) => t.kind === 'cli_anything' && (t.enabled || t.installed))).toHaveLength(0);
    await page.getByPlaceholder('Search harnesses').fill('blender');
    await expect(page.getByText('Blender', { exact: true }).first()).toBeVisible();
    await page.getByPlaceholder('Search harnesses').fill('');
    // Enabling a built-in through its switch updates the registry.
    const npmCard = page.getByTestId('tool-project:npm_script');
    await npmCard.getByRole('switch').click();
    await expect.poll(async () => (await rpc<{ id: string; enabled: boolean }[]>(page, 'tools.list', {})).find((t) => t.id === 'project:npm_script')?.enabled).toBe(true);
    await page.waitForTimeout(1200);
    await page.screenshot({ path: join(SHOTS, '08-tools.png') });
    await app.close();
  });
  test('accounts, signal map, memory and usage', async () => {
    const { app, page } = await launch();
    await expect(page.getByTestId('dashboard')).toBeVisible();
    await rpc(page, 'providers.configure', { providerId: 'mock', patch: { enabled: true, env: { ALIEN_MOCK_FAST: '1' } } });

    // A second account of a provider: its own sign-in and folder, shown under the provider's card.
    await page.getByRole('button', { name: 'Agents' }).first().click();
    const mockCard = page.getByTestId('provider-mock');
    await mockCard.getByRole('button', { name: 'Add account' }).click();
    await mockCard.getByLabel('Account name').fill('Personal');
    await mockCard.getByRole('button', { name: 'Add', exact: true }).click();
    await expect(page.getByTestId('account-mock-personal')).toBeVisible();
    await page.getByTestId('account-mock-personal').scrollIntoViewIfNeeded();
    await page.waitForTimeout(400);
    await page.screenshot({ path: join(SHOTS, '09-accounts.png') });

    // Two accounts of one provider collaborate; the signal map and the memory digest show it.
    const projects = await rpc<{ id: string }[]>(page, 'projects.list', {});
    const project = projects[0] ?? (await rpc<{ id: string }>(page, 'projects.add', { path: repo }));
    const detail = await rpc<{ session: { id: string } }>(page, 'sessions.create', {
      projectId: project.id,
      title: 'Two accounts at work',
      mode: 'lead_workers',
      participants: [
        { providerId: 'mock', id: 'lead', role: 'lead' },
        { providerId: 'mock-personal', id: 'reviewer', role: 'reviewer' },
      ],
    });
    await page.getByRole('button', { name: 'Dashboard' }).first().click();
    await page.getByText('Two accounts at work').first().click();
    const composer = page.getByPlaceholder(/Message /);
    await composer.fill(mock([{ tool: 'request_review', args: { agent: 'reviewer', scope: 'the parser change', focus: 'edge cases' } }, { say: 'Review requested: {{last}}' }]));
    await composer.press('Enter');
    await expect(page.getByText(/Review requested/).first()).toBeVisible({ timeout: 30_000 });
    await expect.poll(async () => (await rpc<{ status: string }[]>(page, 'tasks.list', { sessionId: detail.session.id })).filter((t) => t.status === 'completed').length, { timeout: 30_000 }).toBeGreaterThanOrEqual(2);
    await page.getByRole('tab', { name: /Agent traffic/ }).click();
    await expect(page.getByRole('img', { name: /Agent signal map/ })).toBeVisible();
    await page.waitForTimeout(500);
    await page.screenshot({ path: join(SHOTS, '10-signal-map.png') });
    await page.getByRole('tab', { name: 'Timeline' }).click();
    await page.getByRole('tab', { name: 'Memory' }).click();
    await expect(page.getByText('Session digest')).toBeVisible({ timeout: 15_000 });
    await page.getByRole('button', { name: /Session digest/ }).click();
    await page.waitForTimeout(400);
    await page.screenshot({ path: join(SHOTS, '11-memory.png') });

    await page.getByRole('button', { name: 'Usage' }).first().click();
    await expect(page.getByTestId('usage-page')).toBeVisible();
    await expect(page.getByText('Mock Agent · Personal').first()).toBeVisible({ timeout: 15_000 });
    await page.waitForTimeout(600);
    await page.screenshot({ path: join(SHOTS, '12-usage.png') });
    await page.getByRole('button', { name: 'Dashboard' }).first().click();
    await page.waitForTimeout(800);
    await page.screenshot({ path: join(SHOTS, '13-dashboard-after.png') });
    await app.close();
  });

  test('MCP server card, image attachments, export and workflow resume after a restart', async () => {
    let { app, page } = await launch();
    await expect(page.getByTestId('dashboard')).toBeVisible();
    await rpc(page, 'providers.configure', { providerId: 'mock', patch: { enabled: true, env: { ALIEN_MOCK_FAST: '1' } } });

    // An MCP server added through the UI: validation connects and lists its tools; each tool is enabled on its own.
    await page.getByRole('button', { name: 'Tools' }).first().click();
    await page.getByRole('region', { name: 'MCP servers' }).getByRole('button', { name: 'Add server' }).click();
    const dialog = page.getByRole('dialog', { name: 'Add an MCP server' });
    await dialog.getByPlaceholder('github', { exact: true }).fill('echo');
    await dialog.getByPlaceholder('Issues and pull requests of our repositories').fill('Echo test server');
    await dialog.getByPlaceholder('npx -y @modelcontextprotocol/server-github').fill(`"${process.execPath}" "${ECHO_MCP}"`);
    await dialog.getByPlaceholder('GITHUB_TOKEN=…').fill('ECHO_SECRET=e2e-secret-value');
    await dialog.getByRole('button', { name: 'Add server' }).click();
    const card = page.getByTestId('tool-mcp:echo');
    await expect(card).toBeVisible();
    await card.getByRole('button', { name: /Connect & validate/ }).click();
    const echoSwitch = card.getByRole('switch', { name: 'Let agents use echo' });
    await expect(echoSwitch).toBeVisible({ timeout: 30_000 });
    await expect(card.getByRole('switch', { name: 'Let agents use add' })).toBeVisible();
    await echoSwitch.click();
    await expect(echoSwitch).toHaveAttribute('aria-checked', 'true');
    await card.getByRole('switch', { name: 'Enable echo' }).click();
    await expect(card.getByRole('switch', { name: 'Enable echo' })).toHaveAttribute('aria-checked', 'true');
    await card.scrollIntoViewIfNeeded();
    await page.waitForTimeout(300);
    await page.screenshot({ path: join(SHOTS, '14-mcp-server.png') });
    const stored = await rpc<{ id: string; mcp?: { envNames: string[] } }[]>(page, 'tools.list', {});
    expect(stored.find((t) => t.id === 'mcp:echo')?.mcp?.envNames).toEqual(['ECHO_SECRET']); // the name only; the value is in Credential Manager
    await rpc(page, 'tools.remove', { toolId: 'mcp:echo' }); // also deletes the secret from Credential Manager

    // A message with an image: validated, stored as an attachment, shown in the timeline and handed to the agent.
    const projects = await rpc<{ id: string }[]>(page, 'projects.list', {});
    const project = projects[0] ?? (await rpc<{ id: string }>(page, 'projects.add', { path: repo }));
    await rpc(page, 'sessions.create', { projectId: project.id, title: 'Screenshot question', mode: 'single', participants: [{ providerId: 'mock', id: 'solo', role: 'lead' }] });
    await page.getByRole('button', { name: 'Dashboard' }).first().click();
    await page.getByText('Screenshot question').first().click();
    await page.locator('input[type=file]').setInputFiles({ name: 'pixel.png', mimeType: 'image/png', buffer: Buffer.from(PNG_1PX, 'base64') });
    await expect(page.locator('[aria-label="Attached images"] img')).toHaveCount(1);
    const composer = page.getByPlaceholder(/Message /);
    await composer.fill('What is in this screenshot?');
    await composer.press('Enter');
    await expect(page.getByRole('button', { name: 'Open image' }).first()).toBeVisible({ timeout: 15_000 });
    await expect(page.getByText(/received 1 image\(s\): image\/png/).first()).toBeVisible({ timeout: 15_000 });
    await page.screenshot({ path: join(SHOTS, '15-image-message.png') });

    // Export to Markdown (the save dialog is answered in the main process; the file is written by the app).
    const exportPath = join(base, 'Screenshot question.md');
    await app.evaluate(({ dialog }, filePath) => {
      dialog.showSaveDialog = (async () => ({ canceled: false, filePath })) as unknown as typeof dialog.showSaveDialog;
    }, exportPath);
    await page.getByRole('button', { name: 'Export session' }).click();
    await page.getByRole('menuitem', { name: /Markdown/ }).click();
    await expect.poll(() => existsSync(exportPath), { timeout: 10_000 }).toBe(true);
    const markdown = readFileSync(exportPath, 'utf8');
    expect(markdown).toContain('Screenshot question');
    expect(markdown).toContain('What is in this screenshot?');

    // A review run interrupted by closing the app resumes from the banner without redoing finished steps.
    const review = await rpc<{ session: { id: string } }>(page, 'sessions.create', {
      projectId: project.id,
      title: 'Resume after restart',
      mode: 'review',
      participants: [
        { providerId: 'mock', id: 'lead', role: 'lead' },
        { providerId: 'mock', id: 'reviewer', role: 'reviewer' },
      ],
    });
    const goal = ['Add a changelog entry.', script('lead', [{ say: '<SUMMARY>Changelog updated.</SUMMARY>' }]), script('reviewer', [{ sleep: 4000 }, { say: 'Looks fine.\nVERDICT: APPROVE' }])].join('\n');
    await rpc(page, 'sessions.send', { sessionId: review.session.id, content: goal });
    await expect
      .poll(async () => (await rpc<{ title: string; status: string }[]>(page, 'tasks.list', { sessionId: review.session.id })).some((t) => t.title === 'Review (round 1)' && t.status === 'running'), { timeout: 20_000 })
      .toBe(true);
    await app.close(); // closed mid-run
    ({ app, page } = await launch());
    await expect(page.getByTestId('dashboard')).toBeVisible();
    await page.getByText('Resume after restart').first().click();
    const banner = page.getByRole('status').filter({ hasText: 'was interrupted' });
    await expect(banner).toBeVisible({ timeout: 15_000 });
    await page.screenshot({ path: join(SHOTS, '16-workflow-resume.png') });
    await banner.getByRole('button', { name: 'Resume' }).click();
    await expect.poll(async () => (await rpc<{ status: string }[]>(page, 'workflows.runs', { sessionId: review.session.id }))[0]?.status, { timeout: 30_000 }).toBe('completed');
    await expect(banner).toBeHidden();
    const titles = (await rpc<{ title: string; status: string }[]>(page, 'tasks.list', { sessionId: review.session.id })).map((t) => `${t.title}:${t.status}`);
    expect(titles.filter((t) => t.startsWith('Implement:'))).toEqual(['Implement:completed']); // reused, not redone
    await app.close();
  });

  test('accessibility: no serious or critical WCAG 2 A/AA violations on the main pages', async () => {
    const { app, page } = await launch();
    await expect(page.getByTestId('dashboard')).toBeVisible();
    await page.waitForTimeout(2000);
    const scan = async (label: string) => {
      await page.waitForTimeout(500);
      // Legacy mode: Electron cannot open the extra blank page axe uses to merge frame results.
      const result = await new AxeBuilder({ page }).withTags(['wcag2a', 'wcag2aa']).setLegacyMode(true).analyze();
      return result.violations
        .filter((v) => v.impact === 'serious' || v.impact === 'critical')
        .map((v) => `${label}: ${v.id} (${v.impact}) — ${v.help} — ${v.nodes.slice(0, 3).map((n) => n.target.join(' ')).join(' | ')}`);
    };
    const found: string[] = [];
    found.push(...(await scan('dashboard')));
    for (const [nav, label] of [['Agents', 'agents'], ['Workflows', 'workflows'], ['Tools', 'tools'], ['Usage', 'usage'], ['Code review', 'review']] as const) {
      await page.getByRole('button', { name: nav }).first().click();
      found.push(...(await scan(label)));
    }
    // A two-agent session to scan (self-contained, so this test also runs on its own).
    await rpc(page, 'providers.configure', { providerId: 'mock', patch: { enabled: true, env: { ALIEN_MOCK_FAST: '1' } } });
    const projects = await rpc<{ id: string }[]>(page, 'projects.list', {});
    const project = projects[0] ?? (await rpc<{ id: string }>(page, 'projects.add', { path: repo }));
    await rpc(page, 'sessions.create', {
      projectId: project.id,
      title: 'A11y scan session',
      mode: 'lead_workers',
      participants: [
        { providerId: 'mock', id: 'lead', role: 'lead' },
        { providerId: 'mock', id: 'helper', role: 'consultant' },
      ],
    });
    await page.getByRole('button', { name: 'Dashboard' }).first().click();
    await page.getByText('A11y scan session').first().click();
    await expect(page.getByPlaceholder(/Message /)).toBeVisible();
    found.push(...(await scan('session')));
    await page.getByRole('tab', { name: /Agent traffic/ }).click();
    found.push(...(await scan('session agent traffic')));
    await page.getByRole('tab', { name: 'Memory' }).click();
    found.push(...(await scan('session memory')));

    // The light theme has its own colors: scan the same views again.
    const setTheme = (t: string) => page.evaluate((theme) => (window as unknown as { __alienTest: { state: () => { applyTheme: (t: string) => Promise<void> } } }).__alienTest.state().applyTheme(theme), t);
    await setTheme('light');
    found.push(...(await scan('light: session memory')));
    await page.getByRole('tab', { name: 'Overview' }).click();
    await page.getByRole('tab', { name: /Agent traffic/ }).click();
    found.push(...(await scan('light: session agent traffic')));
    for (const [nav, label] of [['Dashboard', 'light: dashboard'], ['Agents', 'light: agents'], ['Workflows', 'light: workflows'], ['Tools', 'light: tools'], ['Usage', 'light: usage'], ['Code review', 'light: review']] as const) {
      await page.getByRole('button', { name: nav }).first().click();
      found.push(...(await scan(label)));
    }
    await setTheme('dark');
    console.log(found.length ? ['A11Y VIOLATIONS', ...found].join('\n') : 'A11Y: no serious or critical violations');
    expect(found).toEqual([]);
    await app.close();
  });
});
