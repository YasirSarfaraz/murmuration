import type { ProviderConfig } from '@alien/shared';
import { buildChildEnv, resolveExecutable, runCommand } from '../platform/process.js';
import type { DetectResult, ProviderManifest } from './types.js';

/** Resolve a provider binary (user override first) and read its version. */
export async function detectBinary(manifest: ProviderManifest, config: ProviderConfig): Promise<DetectResult> {
  const names = config.binaryPath ? [config.binaryPath] : manifest.binaries.names;
  if (names.length === 0) return { installed: false, error: 'No executable configured' };
  const path = await resolveExecutable(names, config.binaryPath ? [] : manifest.binaries.extraPaths ?? []);
  if (!path) return { installed: false };
  if (!manifest.versionArgs) return { installed: true, path };
  try {
    const res = await runCommand(path, manifest.versionArgs, { timeoutMs: 20_000, env: await buildChildEnv() });
    const output = `${res.stdout}\n${res.stderr}`.trim();
    const version = /(\d+\.\d+\.\d+(?:[-+][\w.]+)?)/.exec(output)?.[1];
    if (res.timedOut) return { installed: true, path, error: 'Version check timed out' };
    return { installed: true, path, version: version ?? output.split(/\r?\n/)[0]?.slice(0, 60) };
  } catch (err) {
    return { installed: true, path, error: `Could not run ${manifest.displayName}: ${(err as Error).message}` };
  }
}
