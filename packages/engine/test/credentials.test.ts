import { describe, expect, it } from 'vitest';
import { MemoryCredentialStore, ScopedCredentialStore } from '../src/platform/credentials.js';

describe('per-profile secret scoping', () => {
  it('keeps two profiles apart in one backing store', () => {
    const backend = new MemoryCredentialStore();
    const a = new ScopedCredentialStore(backend, 'profile-a');
    const b = new ScopedCredentialStore(backend, 'profile-b');
    a.set('mcp:mcp:echo:env:TOKEN', 'secret-a');
    b.set('mcp:mcp:echo:env:TOKEN', 'secret-b');
    expect(a.get('mcp:mcp:echo:env:TOKEN')).toBe('secret-a');
    expect(b.get('mcp:mcp:echo:env:TOKEN')).toBe('secret-b');
    b.delete('mcp:mcp:echo:env:TOKEN');
    expect(a.get('mcp:mcp:echo:env:TOKEN')).toBe('secret-a');
    expect(b.has('mcp:mcp:echo:env:TOKEN')).toBe(false);
  });

  it('lets only the main profile adopt a secret stored before scoping', () => {
    const backend = new MemoryCredentialStore();
    backend.set('apiKey:claude', 'legacy');
    const testProfile = new ScopedCredentialStore(backend, 'profile-test');
    expect(testProfile.has('apiKey:claude')).toBe(false);
    expect(backend.get('apiKey:claude')).toBe('legacy'); // a test profile leaves it alone
    const main = new ScopedCredentialStore(backend, 'profile-main', true);
    expect(main.get('apiKey:claude')).toBe('legacy');
    expect(backend.get('apiKey:claude')).toBeUndefined(); // moved, not copied
    expect(backend.get('profile-main/apiKey:claude')).toBe('legacy');
  });
});
