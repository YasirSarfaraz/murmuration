import { mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { SUPERPOWERS_FILES } from '../resources/superpowers.generated.js';

/**
 * Bundled skill packs are plain Markdown (no hooks, no scripts). They are written into the data folder at startup so
 * agents can load them per session; the user's global agent configuration is never modified.
 */
export function installSkillPacks(dataDir: string): { superpowers: string } {
  const dir = join(dataDir, 'skills', 'superpowers');
  rmSync(dir, { recursive: true, force: true });
  for (const [rel, content] of Object.entries(SUPERPOWERS_FILES)) {
    const file = join(dir, ...rel.split('/'));
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, content, 'utf8');
  }
  return { superpowers: dir };
}
