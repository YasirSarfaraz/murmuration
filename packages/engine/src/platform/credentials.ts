import { createRequire } from 'node:module';

/**
 * Storage for secrets the app itself owns (optional provider API keys, custom tool tokens). Provider CLIs keep their
 * own credentials; this store never reads them. On Windows the backing store is Windows Credential Manager.
 */
export interface CredentialStore {
  get(key: string): string | undefined;
  set(key: string, secret: string): void;
  delete(key: string): void;
  has(key: string): boolean;
}

const SERVICE = 'Murmuration';
/** The service name used before the app was renamed (Alien AI); entries there are moved on first read. */
const LEGACY_SERVICE = 'Alien AI';

interface KeyringEntry {
  getPassword(): string | null | undefined;
  setPassword(value: string): void;
  deletePassword(): boolean | void;
}
type KeyringModule = { Entry: new (service: string, account: string) => KeyringEntry };

export class KeyringCredentialStore implements CredentialStore {
  private readonly keyring: KeyringModule;

  constructor() {
    const require = createRequire(import.meta.url);
    this.keyring = require('@napi-rs/keyring') as KeyringModule;
  }

  private entry(key: string, service = SERVICE): KeyringEntry {
    return new this.keyring.Entry(service, key);
  }

  private read(key: string, service = SERVICE): string | undefined {
    try {
      return this.entry(key, service).getPassword() ?? undefined;
    } catch {
      return undefined;
    }
  }

  get(key: string): string | undefined {
    const value = this.read(key);
    if (value !== undefined) return value;
    // Saved under the app's previous name: move it to the current one (same key, so the same profile owns it).
    const legacy = this.read(key, LEGACY_SERVICE);
    if (legacy === undefined) return undefined;
    try {
      this.set(key, legacy);
      this.entry(key, LEGACY_SERVICE).deletePassword();
    } catch {
      /* keep using the old entry if it cannot be moved */
    }
    return legacy;
  }

  set(key: string, secret: string): void {
    this.entry(key).setPassword(secret);
  }

  delete(key: string): void {
    for (const service of [SERVICE, LEGACY_SERVICE]) {
      try {
        this.entry(key, service).deletePassword();
      } catch {
        /* not present */
      }
    }
  }

  has(key: string): boolean {
    return this.get(key) !== undefined;
  }
}

/** In-memory store for tests and environments without a keyring. */
export class MemoryCredentialStore implements CredentialStore {
  private readonly map = new Map<string, string>();
  get(key: string): string | undefined {
    return this.map.get(key);
  }
  set(key: string, secret: string): void {
    this.map.set(key, secret);
  }
  delete(key: string): void {
    this.map.delete(key);
  }
  has(key: string): boolean {
    return this.map.has(key);
  }
}

export function apiKeyCredentialKey(providerId: string): string {
  return `provider:${providerId}:api-key`;
}

/**
 * One profile's view of the secret store. Every key is prefixed with the profile's own scope, so two profiles of the
 * same Windows user (a second install, a portable copy, a test run with its own data folder) never read, overwrite or
 * delete each other's entries in Windows Credential Manager.
 *
 * `adoptLegacy` lets the main profile take over a secret stored before keys were scoped (unscoped key): it is moved
 * into the scope the first time it is read. Secondary and test profiles never touch unscoped entries.
 */
export class ScopedCredentialStore implements CredentialStore {
  constructor(
    readonly backend: CredentialStore,
    readonly scope: string,
    private readonly adoptLegacy = false,
  ) {}

  private scoped(key: string): string {
    return `${this.scope}/${key}`;
  }

  get(key: string): string | undefined {
    const value = this.backend.get(this.scoped(key));
    if (value !== undefined || !this.adoptLegacy) return value;
    const legacy = this.backend.get(key);
    if (legacy === undefined) return undefined;
    this.backend.set(this.scoped(key), legacy);
    this.backend.delete(key);
    return legacy;
  }

  set(key: string, secret: string): void {
    this.backend.set(this.scoped(key), secret);
  }

  delete(key: string): void {
    this.backend.delete(this.scoped(key));
  }

  has(key: string): boolean {
    return this.get(key) !== undefined;
  }
}
