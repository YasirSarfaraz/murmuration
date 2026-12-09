import { existsSync, mkdirSync } from 'node:fs';
import { rm } from 'node:fs/promises';
import { join } from 'node:path';
import {
  nowIso,
  slugify,
  type DriverKind,
  type ModelInfo,
  type ProviderConfig,
  type ProviderInfo,
  type UsageSnapshot,
} from '@alien/shared';
import type { EventBus } from '../events/bus.js';
import type { Logger } from '../observability/logger.js';
import type { Store } from '../persistence/store.js';
import { apiKeyCredentialKey, type CredentialStore } from '../platform/credentials.js';
import { AcpDriver } from './drivers/acp.js';
import { ClaudeDriver } from './drivers/claude.js';
import { CodexDriver } from './drivers/codex.js';
import { MockDriver } from './drivers/mock.js';
import { BUILTIN_MANIFESTS, customAcpManifest } from './manifests.js';
import type { AuthResult, DetectResult, ProviderDriver, ProviderManifest } from './types.js';

const DEFAULT_CONFIG: ProviderConfig = {
  enabled: true,
  extraArgs: [],
  env: {},
  useUserMcpServers: false,
  apiKeyMode: false,
};

interface ProviderState {
  detect?: DetectResult;
  auth?: AuthResult & { checkedAt: string };
  models: ModelInfo[];
  usage?: UsageSnapshot;
  refreshing?: Promise<void>;
}

/** Builds the manifest of an additional account from its base provider (kept current with the base manifest). */
export function accountManifest(base: ProviderManifest, account: { baseId: string; label: string; home: string }, id: string): ProviderManifest {
  return {
    ...base,
    id,
    displayName: `${base.displayName} · ${account.label}`,
    description: `${base.description} Additional account “${account.label}”, isolated in its own folder.`,
    install: undefined,
    custom: false,
    account,
  };
}

function withTimeout<T>(promise: Promise<T>, ms: number, label: string): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`${label} timed out after ${Math.round(ms / 1000)} s`)), ms);
    promise.then(
      (v) => {
        clearTimeout(timer);
        resolve(v);
      },
      (e: unknown) => {
        clearTimeout(timer);
        reject(e instanceof Error ? e : new Error(String(e)));
      },
    );
  });
}

export class ProviderRegistry {
  private readonly manifests = new Map<string, ProviderManifest>();
  private readonly drivers: Record<DriverKind, ProviderDriver>;
  private readonly state = new Map<string, ProviderState>();
  private usageEmitTimer?: NodeJS.Timeout;

  constructor(
    private readonly store: Store,
    private readonly bus: EventBus,
    private readonly log: Logger,
    private readonly credentials: CredentialStore,
    extraDrivers: Partial<Record<DriverKind, ProviderDriver>> = {},
    /** Folder under which additional accounts get their home folders. */
    private readonly accountsDir?: string,
  ) {
    this.drivers = {
      'claude-stream': new ClaudeDriver(),
      'codex-appserver': new CodexDriver(),
      acp: new AcpDriver(log.child('acp')),
      mock: new MockDriver(),
      ...extraDrivers,
    };
    for (const m of BUILTIN_MANIFESTS) this.manifests.set(m.id, m);
    for (const row of this.store.listProviderConfigs()) {
      const stored = row.customManifest as (Partial<ProviderManifest> & { account?: ProviderManifest['account'] }) | undefined;
      if (!stored) continue;
      if (stored.account) {
        const base = this.manifests.get(stored.account.baseId);
        if (base) this.manifests.set(row.providerId, accountManifest(base, stored.account, row.providerId));
      } else {
        this.manifests.set(row.providerId, stored as ProviderManifest);
      }
    }
  }

  ids(): string[] {
    return [...this.manifests.keys()];
  }

  manifest(id: string): ProviderManifest | undefined {
    return this.manifests.get(id);
  }

  driverFor(id: string): ProviderDriver | undefined {
    const m = this.manifests.get(id);
    return m ? this.drivers[m.driver] : undefined;
  }

  /** The user's stored configuration (without account isolation variables). */
  private storedConfig(id: string): ProviderConfig {
    const stored = this.store.getProviderConfig(id)?.config ?? {};
    const base: ProviderConfig = { ...DEFAULT_CONFIG, enabled: id !== 'mock' };
    return { ...base, ...(stored as Partial<ProviderConfig>), env: { ...((stored as Partial<ProviderConfig>).env ?? {}) } };
  }

  /**
   * Effective configuration used for every CLI call. For an additional account the isolation variables point the
   * CLI at the account's home folder; they always win over user-set variables so accounts cannot leak into each other.
   */
  config(id: string): ProviderConfig {
    const cfg = this.storedConfig(id);
    const m = this.manifests.get(id);
    if (m?.account && m.accountHome) {
      for (const [name, sub] of Object.entries(m.accountHome.vars)) cfg.env[name] = sub ? join(m.account.home, sub) : m.account.home;
    }
    return cfg;
  }

  /** Adds another signed-in account of a provider, isolated in its own home folder. */
  addAccount(baseId: string, label: string): ProviderInfo {
    const base = this.manifests.get(baseId);
    if (!base || base.account) throw new Error('Accounts can only be added to a built-in or custom provider.');
    if (!base.accountHome) throw new Error(base.accountsUnsupported ?? `${base.displayName} does not support multiple accounts.`);
    if (!this.accountsDir) throw new Error('Accounts are not available in this engine.');
    const clean = label.trim().slice(0, 40);
    if (!clean) throw new Error('Give the account a name, for example “Work” or “Personal”.');
    const taken = new Set([...this.manifests.values()].filter((m) => m.account?.baseId === baseId).map((m) => m.account!.label.toLowerCase()));
    if (taken.has(clean.toLowerCase())) throw new Error(`${base.displayName} already has an account named “${clean}”.`);
    const slug = slugify(clean) || 'account';
    let id = `${baseId}-${slug}`;
    for (let n = 2; this.manifests.has(id); n++) id = `${baseId}-${slug}-${n}`;
    const home = join(this.accountsDir, id);
    mkdirSync(home, { recursive: true });
    for (const sub of Object.values(base.accountHome.vars)) if (sub) mkdirSync(join(home, sub), { recursive: true });
    const account = { baseId, label: clean, home };
    this.manifests.set(id, accountManifest(base, account, id));
    const baseConfig = this.storedConfig(baseId);
    this.store.saveProviderConfig(id, { ...DEFAULT_CONFIG, enabled: true, binaryPath: baseConfig.binaryPath } as unknown as Record<string, unknown>, { account } as unknown as Record<string, unknown>);
    this.store.audit('user', 'provider.account.add', id, { baseId, label: clean });
    this.emitAll();
    void this.refresh(id).catch((err: Error) => this.log.warn('account refresh failed', { id, err }));
    return this.info(id)!;
  }

  /**
   * Removes an account from the app. With deleteHome, also deletes its folder (and the CLI's sign-in stored there).
   * Windows keeps a folder locked briefly after a CLI process exits, so deletion retries for a few seconds.
   */
  async removeAccount(id: string, deleteHome: boolean): Promise<{ folderDeleted: boolean; folder: string }> {
    const m = this.manifests.get(id);
    if (!m?.account) throw new Error('Only additional accounts can be removed.');
    const folder = m.account.home;
    this.manifests.delete(id);
    this.state.delete(id);
    this.store.deleteProviderConfig(id);
    this.store.audit('user', 'provider.account.remove', id, { deleteHome });
    this.emitAll();
    let folderDeleted = false;
    if (deleteHome && this.accountsDir && folder.startsWith(this.accountsDir) && existsSync(folder)) {
      try {
        await rm(folder, { recursive: true, force: true, maxRetries: 30, retryDelay: 250 });
        folderDeleted = true;
      } catch (err) {
        this.log.warn('account folder could not be deleted', { id, folder, err });
      }
    }
    return { folderDeleted, folder };
  }

  apiKey(id: string): string | undefined {
    return this.credentials.get(apiKeyCredentialKey(id));
  }

  setApiKey(id: string, apiKey: string | null): void {
    if (apiKey) this.credentials.set(apiKeyCredentialKey(id), apiKey);
    else this.credentials.delete(apiKeyCredentialKey(id));
    this.store.audit('user', apiKey ? 'provider.apiKey.set' : 'provider.apiKey.cleared', id);
  }

  info(id: string): ProviderInfo | undefined {
    const m = this.manifests.get(id);
    if (!m) return undefined;
    const st = this.state.get(id) ?? { models: [] };
    const config = this.config(id);
    const detect = st.detect;
    let authState = st.auth;
    if (config.apiKeyMode) {
      const hasKey = this.credentials.has(apiKeyCredentialKey(id));
      authState = {
        state: hasKey ? 'authenticated' : 'unauthenticated',
        method: 'API key (Windows Credential Manager)',
        detail: hasKey ? undefined : 'API-key mode is on but no key is stored.',
        checkedAt: nowIso(),
      };
    }
    const models = st.models.length ? st.models : (m.staticModels ?? []);
    return {
      id: m.id,
      displayName: m.displayName,
      vendor: m.vendor,
      color: m.color,
      driver: m.driver,
      verification: m.verification,
      verificationNote: m.verificationNote,
      description: m.description,
      custom: Boolean(m.custom),
      install: {
        state: detect ? (detect.installed ? (detect.error ? 'error' : 'installed') : 'not_installed') : 'unknown',
        path: detect?.path,
        version: detect?.version,
        error: detect?.error,
        installHint: m.install?.notes,
        installCommand: m.install?.command,
        docsUrl: m.install?.url,
      },
      auth: {
        state: authState?.state ?? 'unknown',
        method: authState?.method,
        plan: authState?.plan,
        account: authState?.account,
        detail: authState?.detail,
        checkedAt: authState?.checkedAt,
        expiresAt: authState?.expiresAt,
        canLogin: Boolean(m.login) && m.driver !== 'mock',
        canLogout: Boolean(m.logout),
      },
      capabilities: m.capabilities,
      models,
      defaultModel: models.find((x) => x.isDefault)?.id,
      usage: st.usage ?? this.lastReportedUsage(id),
      limitations: m.limitations,
      config,
      checking: Boolean(st.refreshing),
      account: m.account,
      accounts: m.account
        ? { supported: false, verified: false }
        : m.accountHome
          ? { supported: true, verified: m.accountHome.verified, note: m.accountHome.note }
          : { supported: false, verified: false, note: m.accountsUnsupported ?? 'This provider does not support multiple accounts.' },
    };
  }

  list(): ProviderInfo[] {
    return this.ids()
      .map((id) => this.info(id))
      .filter((p): p is ProviderInfo => Boolean(p));
  }

  private disposed = false;

  /** Engine shutdown: background refreshes and events stop before the database closes. */
  dispose(): void {
    this.disposed = true;
    if (this.usageEmitTimer) clearTimeout(this.usageEmitTimer);
  }

  private emitAll(): void {
    if (this.disposed) return;
    this.bus.emit({ type: 'providers.updated', providers: this.list() });
  }

  /** Resolved binary path (detecting if needed). */
  async binary(id: string): Promise<string | undefined> {
    let st = this.state.get(id);
    if (!st?.detect) {
      await this.refresh(id, { models: false, auth: false });
      st = this.state.get(id);
    }
    return st?.detect?.installed ? st.detect.path : undefined;
  }

  /** Refresh detection, auth, models and usage. Concurrent refreshes of one provider are coalesced. */
  async refresh(id?: string, options: { models?: boolean; auth?: boolean } = {}): Promise<ProviderInfo[]> {
    const ids = id ? [id] : this.ids();
    await Promise.all(ids.map((pid) => this.refreshOne(pid, options)));
    this.emitAll();
    return this.list();
  }

  private refreshOne(id: string, options: { models?: boolean; auth?: boolean }): Promise<void> {
    if (this.disposed) return Promise.resolve();
    const st = this.state.get(id) ?? { models: [] };
    this.state.set(id, st);
    if (st.refreshing) return st.refreshing;
    const manifest = this.manifests.get(id);
    const driver = this.driverFor(id);
    if (!manifest || !driver) return Promise.resolve();
    const config = this.config(id);
    const run = async () => {
      try {
        st.detect = await withTimeout(driver.detect(manifest, config), 30_000, `${manifest.displayName} detection`);
      } catch (err) {
        st.detect = { installed: false, error: (err as Error).message };
      }
      const binary = st.detect.installed ? st.detect.path : undefined;
      if (!binary) {
        st.auth = { state: 'unknown', detail: 'Not installed', checkedAt: nowIso() };
        return;
      }
      if (options.auth !== false) {
        try {
          const auth = await withTimeout(driver.authStatus(manifest, binary, config), 60_000, `${manifest.displayName} auth check`);
          st.auth = { ...auth, checkedAt: nowIso() };
        } catch (err) {
          st.auth = { state: 'error', detail: (err as Error).message, checkedAt: nowIso() };
        }
      }
      const authed = config.apiKeyMode || st.auth?.state === 'authenticated' || st.auth?.state === 'unknown';
      if (options.models !== false && authed && manifest.capabilities.modelDiscovery) {
        try {
          const models = await withTimeout(driver.listModels(manifest, binary, config), 60_000, `${manifest.displayName} model discovery`);
          if (models.length) st.models = models;
        } catch (err) {
          this.log.warn('model discovery failed', { provider: id, err });
        }
      }
      if (options.models !== false && driver.usage && authed) {
        try {
          st.usage = (await withTimeout(driver.usage(manifest, binary, config), 60_000, `${manifest.displayName} usage`)) ?? st.usage;
        } catch (err) {
          this.log.warn('usage query failed', { provider: id, err });
        }
      }
    };
    st.refreshing = run().finally(() => {
      st.refreshing = undefined;
      this.emitAll();
    });
    this.emitAll();
    return st.refreshing;
  }

  configure(id: string, patch: Partial<ProviderConfig>): ProviderInfo {
    const m = this.manifests.get(id);
    if (!m) throw new Error(`Unknown provider ${id}`);
    const current = this.storedConfig(id);
    const next: ProviderConfig = {
      ...current,
      ...patch,
      extraArgs: Array.isArray(patch.extraArgs) ? patch.extraArgs.map(String) : current.extraArgs,
      env: patch.env && typeof patch.env === 'object' ? Object.fromEntries(Object.entries(patch.env).map(([k, v]) => [k, String(v)])) : current.env,
    };
    this.store.saveProviderConfig(id, next as unknown as Record<string, unknown>);
    this.store.audit('user', 'provider.configure', id, { keys: Object.keys(patch) });
    const st = this.state.get(id);
    if (st && (patch.binaryPath !== undefined || patch.env !== undefined)) {
      // A new binary or environment can change everything: detect again right away instead of showing "unknown".
      st.detect = undefined;
      void this.refresh(id).catch((err: Error) => this.log.warn('refresh after configure failed', { provider: id, err }));
    }
    this.emitAll();
    return this.info(id)!;
  }

  addCustom(input: { id: string; displayName: string; command: string; args: string[]; loginCommand?: string[] }): ProviderInfo {
    if (this.manifests.has(input.id)) throw new Error(`A provider with id "${input.id}" already exists`);
    const manifest = customAcpManifest(input);
    this.manifests.set(manifest.id, manifest);
    this.store.saveProviderConfig(manifest.id, { ...DEFAULT_CONFIG, enabled: false } as unknown as Record<string, unknown>, manifest as unknown as Record<string, unknown>);
    this.store.audit('user', 'provider.custom.add', manifest.id, { command: input.command, args: input.args });
    this.emitAll();
    return this.info(manifest.id)!;
  }

  removeCustom(id: string): void {
    const m = this.manifests.get(id);
    if (!m?.custom) throw new Error('Only custom providers can be removed');
    this.manifests.delete(id);
    this.state.delete(id);
    this.store.deleteProviderConfig(id);
    this.store.audit('user', 'provider.custom.remove', id);
    this.emitAll();
  }

  /**
   * The last quota a provider reported during a run, after a restart: only windows that have not reset yet, labelled
   * with when they were reported. Nothing is estimated; once every window has reset, nothing is shown.
   */
  private lastReportedUsage(id: string): UsageSnapshot | undefined {
    const saved = this.store.getSetting<UsageSnapshot | null>(`usage.lastReported.${id}`, null);
    if (!saved?.windows?.length) return undefined;
    const now = Date.now();
    const windows = saved.windows.filter((w) => w.resetsAt && Date.parse(w.resetsAt) > now);
    if (!windows.length) return undefined;
    return { ...saved, windows, note: `Last reported ${new Date(saved.updatedAt).toLocaleString()}; refreshed by the next run.` };
  }

  /** Usage snapshots reported during runs (e.g. Claude rate_limit_event, Codex rateLimits/updated). */
  updateUsage(snapshot: UsageSnapshot): void {
    const st = this.state.get(snapshot.providerId) ?? { models: [] };
    st.usage = snapshot;
    this.state.set(snapshot.providerId, st);
    // Kept so the figures survive a restart (Claude Code reports quota only during runs).
    if (!this.disposed && snapshot.windows.length) this.store.setSetting(`usage.lastReported.${snapshot.providerId}`, snapshot);
    if (this.usageEmitTimer) return;
    this.usageEmitTimer = setTimeout(() => {
      this.usageEmitTimer = undefined;
      this.emitAll();
    }, 1000);
    this.usageEmitTimer.unref();
  }

  /** Mark a provider as signed out after a run fails with an authentication error. */
  markAuthProblem(id: string, detail: string): void {
    const st = this.state.get(id) ?? { models: [] };
    st.auth = { state: 'unauthenticated', detail, checkedAt: nowIso() };
    this.state.set(id, st);
    this.emitAll();
  }

  async test(id: string): Promise<{ ok: boolean; message: string; durationMs: number }> {
    const started = Date.now();
    const manifest = this.manifests.get(id);
    const driver = this.driverFor(id);
    if (!manifest || !driver) return { ok: false, message: 'Unknown provider', durationMs: 0 };
    const binary = await this.binary(id);
    if (!binary) return { ok: false, message: `${manifest.displayName} is not installed`, durationMs: Date.now() - started };
    if (!driver.test) return { ok: true, message: 'Installed (no connection test available)', durationMs: Date.now() - started };
    try {
      const res = await withTimeout(driver.test(manifest, binary, this.config(id), this.log), 90_000, 'Connection test');
      this.store.audit('user', 'provider.test', id, { ok: res.ok });
      void this.refresh(id, { models: true });
      return { ...res, durationMs: Date.now() - started };
    } catch (err) {
      return { ok: false, message: (err as Error).message, durationMs: Date.now() - started };
    }
  }
}
