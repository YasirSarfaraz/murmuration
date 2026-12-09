import { existsSync, mkdirSync, readdirSync, statSync, writeFileSync } from 'node:fs';
import { basename, join, relative, resolve } from 'node:path';
import { newId, nowIso, type Project, type ProjectFileEntry } from '@alien/shared';
import type { EventBus } from '../events/bus.js';
import type { Git } from '../git/git.js';
import { isWithin } from '../permissions/policy.js';
import type { Store } from '../persistence/store.js';

const HIDDEN_DIRS = new Set(['.git', 'node_modules', '.venv', '__pycache__', '.next', 'dist', 'out', 'target', '.idea', '.vs']);

export class ProjectService {
  constructor(
    private readonly store: Store,
    private readonly bus: EventBus,
    private readonly git: Git,
  ) {}

  list(): Project[] {
    return this.store.listProjects();
  }

  get(id: string): Project {
    const p = this.store.getProject(id);
    if (!p) throw new Error('Project not found');
    return p;
  }

  async add(path: string, name?: string): Promise<Project> {
    const full = resolve(path);
    if (!existsSync(full) || !statSync(full).isDirectory()) throw new Error(`Folder not found: ${full}`);
    const existing = this.store.getProjectByPath(full);
    if (existing) {
      const updated = this.store.updateProject({ ...existing, isGitRepo: await this.git.isRepo(full), lastOpenedAt: nowIso() });
      this.bus.emit({ type: 'project.updated', project: updated });
      return updated;
    }
    const isGitRepo = await this.git.isRepo(full);
    const project: Project = {
      id: newId('prj'),
      name: name?.trim() || basename(full),
      path: full,
      isGitRepo,
      createdAt: nowIso(),
      lastOpenedAt: nowIso(),
      settings: { defaultBranch: isGitRepo ? await this.git.currentBranch(full) : undefined },
    };
    this.store.insertProject(project);
    this.store.audit('user', 'project.add', full);
    this.bus.emit({ type: 'project.updated', project });
    return project;
  }

  async create(parentDir: string, name: string, initGit: boolean): Promise<Project> {
    const safeName = name.replace(/[<>:"/\\|?*\x00-\x1f]/g, '').trim();
    if (!safeName) throw new Error('Invalid project name');
    const dir = join(resolve(parentDir), safeName);
    if (existsSync(dir) && readdirSync(dir).length > 0) throw new Error(`Folder already exists and is not empty: ${dir}`);
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, 'README.md'), `# ${safeName}\n\nCreated with Murmuration.\n`, 'utf8');
    if (initGit) {
      await this.git.init(dir);
      await this.git.commitAll(dir, 'Initial commit');
    }
    return this.add(dir, safeName);
  }

  update(id: string, patch: Record<string, unknown>): Project {
    const p = this.get(id);
    const next: Project = {
      ...p,
      name: typeof patch.name === 'string' && patch.name.trim() ? patch.name.trim() : p.name,
      settings: { ...p.settings, ...(typeof patch.settings === 'object' && patch.settings ? (patch.settings as Project['settings']) : {}) },
    };
    this.store.updateProject(next);
    this.bus.emit({ type: 'project.updated', project: next });
    return next;
  }

  /** Remove the project from the app (never deletes files on disk). */
  remove(id: string): void {
    this.store.deleteProject(id);
    this.store.audit('user', 'project.remove', id);
    this.bus.emit({ type: 'project.removed', projectId: id });
  }

  files(id: string, dir?: string): ProjectFileEntry[] {
    const project = this.get(id);
    const target = dir ? resolve(project.path, dir) : project.path;
    if (!isWithin(target, project.path)) throw new Error('Path is outside the project');
    if (!existsSync(target)) return [];
    const entries = readdirSync(target, { withFileTypes: true })
      .filter((e) => !(e.isDirectory() && HIDDEN_DIRS.has(e.name)))
      .map((e) => {
        const full = join(target, e.name);
        let size: number | undefined;
        try {
          size = e.isFile() ? statSync(full).size : undefined;
        } catch {
          size = undefined;
        }
        return { name: e.name, path: relative(project.path, full), type: e.isDirectory() ? ('dir' as const) : ('file' as const), size };
      });
    return entries.sort((a, b) => (a.type === b.type ? a.name.localeCompare(b.name) : a.type === 'dir' ? -1 : 1));
  }
}
