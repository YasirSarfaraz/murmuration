import { useState } from 'react';
import { FolderOpen, FolderPlus } from 'lucide-react';
import { Button, Field, Input, Modal, Switch, Tabs } from '../../components/ui';
import { rpc } from '../../lib/rpc';
import { act, useApp } from '../../store/app';

export function AddProjectDialog() {
  const open = useApp((s) => s.addProjectOpen);
  const setOpen = useApp((s) => s.setAddProjectOpen);
  const [tab, setTab] = useState('open');
  const [path, setPath] = useState('');
  const [parent, setParent] = useState('');
  const [name, setName] = useState('');
  const [initGit, setInitGit] = useState(true);
  const [busy, setBusy] = useState(false);

  const done = (projectId?: string) => {
    if (!projectId) return;
    useApp.setState({ activeProjectId: projectId });
    setOpen(false);
    setPath('');
    setName('');
  };

  return (
    <Modal
      open={open}
      onOpenChange={setOpen}
      title="Add a project"
      description="Agents work inside the project folder. Git repositories unlock worktrees, diffs, merges and checkpoints."
      width="max-w-lg"
      footer={
        <>
          <Button onClick={() => setOpen(false)}>Cancel</Button>
          {tab === 'open' ? (
            <Button
              variant="primary"
              loading={busy}
              disabled={!path}
              onClick={async () => {
                setBusy(true);
                const p = await act(() => rpc('projects.add', { path }), 'Project added');
                setBusy(false);
                done(p?.id);
              }}
            >
              Add project
            </Button>
          ) : (
            <Button
              variant="primary"
              loading={busy}
              disabled={!parent || !name}
              onClick={async () => {
                setBusy(true);
                const p = await act(() => rpc('projects.create', { parentDir: parent, name, initGit }), 'Project created');
                setBusy(false);
                done(p?.id);
              }}
            >
              Create project
            </Button>
          )}
        </>
      }
    >
      <Tabs value={tab} onValueChange={setTab} className="mb-4" tabs={[{ value: 'open', label: 'Open existing folder' }, { value: 'create', label: 'Create new project' }]} />
      {tab === 'open' ? (
        <Field label="Folder">
          <div className="flex gap-2">
            <Input value={path} onChange={(e) => setPath(e.target.value)} placeholder="C:\\src\\my-repo" />
            <Button icon={<FolderOpen className="size-3.5" />} onClick={async () => setPath((await window.alien.selectFolder('Select a project folder')) ?? path)}>
              Browse
            </Button>
          </div>
        </Field>
      ) : (
        <div className="space-y-3">
          <Field label="Parent folder">
            <div className="flex gap-2">
              <Input value={parent} onChange={(e) => setParent(e.target.value)} placeholder="C:\\src" />
              <Button icon={<FolderPlus className="size-3.5" />} onClick={async () => setParent((await window.alien.selectFolder('Select a parent folder')) ?? parent)}>
                Browse
              </Button>
            </div>
          </Field>
          <Field label="Project name">
            <Input value={name} onChange={(e) => setName(e.target.value)} placeholder="my-new-project" />
          </Field>
          <Switch checked={initGit} onChange={setInitGit} label="Initialize a git repository (recommended)" />
        </div>
      )}
    </Modal>
  );
}
