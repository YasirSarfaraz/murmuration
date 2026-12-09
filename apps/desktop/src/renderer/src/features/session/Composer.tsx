import { useEffect, useMemo, useRef, useState, type ClipboardEvent, type DragEvent } from 'react';
import { FileText, Folder, ImagePlus, Paperclip, Pause, Play, Send, Square, X } from 'lucide-react';
import type { FileRef, Participant, ProjectFileEntry, Session } from '@alien/shared';
import { Badge, Button, IconButton, Modal, Select, Spinner } from '../../components/ui';
import { bytes, cn, MODE_INFO } from '../../lib/format';
import { rpc } from '../../lib/rpc';
import { act, useApp } from '../../store/app';

const WORKFLOW_MODES = new Set(['review', 'parallel', 'debate', 'consensus', 'automatic', 'custom']);
const IMAGE_TYPES = new Set(['image/png', 'image/jpeg', 'image/gif', 'image/webp']);
const MAX_IMAGES = 8;
const MAX_IMAGE_BYTES = 8 * 1024 * 1024;

interface PendingImage {
  id: string;
  name: string;
  preview: string;
  bytes: number;
}

const readAsDataUrl = (file: Blob) =>
  new Promise<string>((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(String(reader.result));
    reader.onerror = () => reject(reader.error ?? new Error('Could not read the file'));
    reader.readAsDataURL(file);
  });

export function Composer({ session, participants }: { session: Session; participants: Participant[] }) {
  const [text, setText] = useState('');
  const [target, setTarget] = useState<string>('');
  const [files, setFiles] = useState<FileRef[]>([]);
  const [images, setImages] = useState<PendingImage[]>([]);
  const [uploading, setUploading] = useState(0);
  const [dragging, setDragging] = useState(false);
  const [sending, setSending] = useState(false);
  const [picker, setPicker] = useState(false);
  const ref = useRef<HTMLTextAreaElement>(null);
  const fileInput = useRef<HTMLInputElement>(null);
  const providers = useApp((s) => s.providers);
  const running = session.status === 'running' || session.status === 'waiting_approval';
  const primary = participants.find((p) => p.id === session.primaryParticipantId);
  // Workflow modes address the whole team (unless one agent is picked, or a run is already in progress).
  const teamGoal = WORKFLOW_MODES.has(session.mode) && !target && !running;
  const recipient = participants.find((p) => p.id === (target || session.primaryParticipantId));
  const recipientTakesImages = useMemo(() => providers.find((p) => p.id === recipient?.providerId)?.capabilities.images ?? false, [providers, recipient?.providerId]);
  const placeholder = teamGoal
    ? `Describe the goal for the team — ${MODE_INFO[session.mode]?.label ?? session.mode} mode runs it step by step… (Enter to send)`
    : `Message ${target ? (participants.find((p) => p.id === target)?.displayName ?? target) : (primary?.displayName ?? 'the primary agent')}… (Enter to send, Shift+Enter for a new line)`;

  useEffect(() => {
    const el = ref.current;
    if (!el) return;
    el.style.height = 'auto';
    el.style.height = `${Math.min(260, Math.max(44, el.scrollHeight))}px`;
  }, [text]);

  const addImages = async (list: File[]) => {
    const notify = useApp.getState().notify;
    const usable = list.filter((f) => IMAGE_TYPES.has(f.type));
    if (usable.length < list.length) notify('warning', 'Only PNG, JPEG, GIF and WebP images can be attached.');
    let count = images.length + uploading;
    for (const file of usable) {
      if (count >= MAX_IMAGES) {
        notify('warning', `At most ${MAX_IMAGES} images per message.`);
        break;
      }
      if (file.size > MAX_IMAGE_BYTES) {
        notify('warning', `${file.name || 'Image'} is larger than 8 MB.`);
        continue;
      }
      count++;
      setUploading((n) => n + 1);
      try {
        const dataUrl = await readAsDataUrl(file);
        const art = await act(() =>
          rpc('attachments.add', { sessionId: session.id, name: file.name || 'pasted image', mimeType: file.type as 'image/png', data: dataUrl.slice(dataUrl.indexOf(',') + 1) }),
        );
        if (art) setImages((prev) => [...prev, { id: art.id, name: file.name || 'pasted image', preview: dataUrl, bytes: art.bytes ?? file.size }]);
      } finally {
        setUploading((n) => n - 1);
      }
    }
  };

  const refuseImages = () => useApp.getState().notify('warning', `${recipient?.displayName ?? 'This agent'} does not accept images.`);

  const onPaste = (e: ClipboardEvent<HTMLTextAreaElement>) => {
    const pasted = [...e.clipboardData.items]
      .filter((i) => i.kind === 'file' && i.type.startsWith('image/'))
      .map((i) => i.getAsFile())
      .filter((f): f is File => Boolean(f));
    if (!pasted.length) return;
    e.preventDefault();
    if (!recipientTakesImages) return refuseImages();
    void addImages(pasted);
  };

  const onDrop = (e: DragEvent<HTMLDivElement>) => {
    e.preventDefault();
    setDragging(false);
    const dropped = [...e.dataTransfer.files];
    if (!dropped.length) return;
    if (!recipientTakesImages) return refuseImages();
    void addImages(dropped);
  };

  const send = async () => {
    const content = text.trim();
    if (!content || sending || uploading) return;
    setSending(true);
    const res = await act(() => rpc('sessions.send', { sessionId: session.id, content, target: target || undefined, files, images: images.map((i) => i.id) }));
    setSending(false);
    if (res) {
      setText('');
      setFiles([]);
      setImages([]);
    }
  };

  return (
    <div className="border-t border-border bg-bg px-5 pt-3 pb-4">
      <div className="mx-auto max-w-4xl">
        {files.length > 0 && (
          <div className="mb-2 flex flex-wrap gap-1">
            {files.map((f) => (
              <Badge key={f.path} className="pr-1">
                {f.path}
                <button className="ml-0.5 rounded hover:text-fg" onClick={() => setFiles(files.filter((x) => x.path !== f.path))} aria-label={`Remove ${f.path}`}>
                  <X className="size-3" />
                </button>
              </Badge>
            ))}
          </div>
        )}
        <div
          onDragOver={(e) => {
            if ([...e.dataTransfer.types].includes('Files')) {
              e.preventDefault();
              setDragging(true);
            }
          }}
          onDragLeave={() => setDragging(false)}
          onDrop={onDrop}
          className={cn(
            'rounded-[18px] border bg-panel shadow-[var(--shadow-card)] transition-[border-color,box-shadow] duration-200 ease-[var(--ease-out)] focus-within:border-accent/50 focus-within:shadow-[0_0_0_3px_var(--ring)]',
            dragging ? 'border-accent shadow-[0_0_0_3px_var(--ring)]' : 'border-border',
          )}
        >
          {(images.length > 0 || uploading > 0) && (
            <div className="flex flex-wrap gap-2 px-3 pt-3" aria-label="Attached images">
              {images.map((img) => (
                <figure key={img.id} className="enter-pop group relative size-14 overflow-hidden rounded-[10px] border border-border bg-panel-2" title={`${img.name} · ${bytes(img.bytes)}`}>
                  <img src={img.preview} alt={img.name} className="size-full object-cover" />
                  <button
                    className="absolute top-1 right-1 flex size-5 items-center justify-center rounded-full bg-black/60 text-white opacity-0 transition-opacity duration-150 group-hover:opacity-100 focus-visible:opacity-100"
                    onClick={() => setImages(images.filter((x) => x.id !== img.id))}
                    aria-label={`Remove ${img.name}`}
                  >
                    <X className="size-3" />
                  </button>
                </figure>
              ))}
              {uploading > 0 && (
                <div className="flex size-14 items-center justify-center rounded-[10px] border border-dashed border-border-strong" role="status" aria-label="Uploading image">
                  <Spinner />
                </div>
              )}
            </div>
          )}
          <textarea
            ref={ref}
            value={text}
            onChange={(e) => setText(e.target.value)}
            onPaste={onPaste}
            onKeyDown={(e) => {
              if (e.key === 'Enter' && !e.shiftKey && !e.nativeEvent.isComposing) {
                e.preventDefault();
                void send();
              }
            }}
            placeholder={placeholder}
            aria-label="Message"
            className="block max-h-[260px] min-h-[44px] w-full resize-none bg-transparent px-4 pt-3 pb-1 text-[13.5px] text-fg placeholder:text-faint outline-none"
          />
          <div className="flex items-center gap-2 px-2.5 pb-2">
            <IconButton label="Attach file references" onClick={() => setPicker(true)}>
              <Paperclip className="size-4" />
            </IconButton>
            <IconButton
              label={recipientTakesImages ? 'Attach images (or paste or drop them)' : `${recipient?.displayName ?? 'This agent'} does not accept images`}
              disabled={!recipientTakesImages || images.length >= MAX_IMAGES}
              onClick={() => fileInput.current?.click()}
            >
              <ImagePlus className="size-4" />
            </IconButton>
            <input
              ref={fileInput}
              type="file"
              accept="image/png,image/jpeg,image/gif,image/webp"
              multiple
              hidden
              onChange={(e) => {
                const list = [...(e.target.files ?? [])];
                e.target.value = '';
                void addImages(list);
              }}
            />
            <Select value={target} onChange={(e) => setTarget(e.target.value)} className="h-7 text-[12px]" aria-label="Recipient">
              <option value="">{teamGoal ? 'To: the team (workflow)' : `To: ${primary?.displayName ?? 'primary'} (primary)`}</option>
              {participants
                .filter((p) => p.id !== session.primaryParticipantId)
                .map((p) => (
                  <option key={p.id} value={p.id}>
                    To: {p.displayName} ({p.role})
                  </option>
                ))}
            </Select>
            <Badge tone="info">{MODE_INFO[session.mode]?.label ?? session.mode}</Badge>
            <div className="ml-auto flex items-center gap-1.5">
              {running && (
                <>
                  <Button size="sm" variant="ghost" icon={<Pause className="size-3.5" />} onClick={() => void act(() => rpc('sessions.pause', { sessionId: session.id }), 'Paused: no new delegations will start')}>
                    Pause
                  </Button>
                  <Button size="sm" variant="danger" icon={<Square className="size-3.5" />} onClick={() => void act(() => rpc('sessions.stop', { sessionId: session.id }), 'Stopped all agent work in this session')}>
                    Stop
                  </Button>
                </>
              )}
              {(session.status === 'paused' || session.status === 'interrupted') && (
                <Button size="sm" variant="subtle" icon={<Play className="size-3.5" />} onClick={() => void act(() => rpc('sessions.resume', { sessionId: session.id }))}>
                  Resume
                </Button>
              )}
              <Button size="sm" variant="primary" icon={<Send className="size-3.5" />} loading={sending} disabled={!text.trim() || uploading > 0} onClick={() => void send()}>
                Send
              </Button>
            </div>
          </div>
        </div>
      </div>
      <FilePicker open={picker} onOpenChange={setPicker} projectId={session.projectId} onPick={(f) => setFiles((prev) => (prev.some((x) => x.path === f.path) ? prev : [...prev, f]))} />
    </div>
  );
}

function FilePicker({ open, onOpenChange, projectId, onPick }: { open: boolean; onOpenChange: (o: boolean) => void; projectId: string; onPick: (f: FileRef) => void }) {
  const [dir, setDir] = useState('');
  const [entries, setEntries] = useState<ProjectFileEntry[] | undefined>();
  useEffect(() => {
    if (!open) return;
    setEntries(undefined);
    void act(() => rpc('projects.files', { projectId, dir: dir || undefined })).then((e) => setEntries(e ?? []));
  }, [open, dir, projectId]);
  return (
    <Modal open={open} onOpenChange={onOpenChange} title="Attach file references" description="Agents receive the paths (not the file contents) and read files themselves within their permissions." width="max-w-lg">
      <div className="mb-2 flex items-center gap-2 text-[12px] text-muted">
        <button className="hover:text-fg" onClick={() => setDir('')}>
          project
        </button>
        {dir
          .split(/[\\/]/)
          .filter(Boolean)
          .map((part, i, all) => (
            <button key={i} className="hover:text-fg" onClick={() => setDir(all.slice(0, i + 1).join('/'))}>
              / {part}
            </button>
          ))}
      </div>
      {!entries ? (
        <div className="space-y-1.5 rounded-lg border border-border p-2" role="status" aria-label="Loading files">
          {[0, 1, 2, 3].map((i) => (
            <div key={i} className="skeleton h-6" style={{ width: `${70 - i * 12}%` }} />
          ))}
        </div>
      ) : (
        <ul className="max-h-[50vh] overflow-auto rounded-lg border border-border">
          {entries.map((e) => (
            <li key={e.path}>
              <button
                className="flex w-full items-center gap-2 px-3 py-1.5 text-left text-[12.5px] hover:bg-panel-2"
                onClick={() => {
                  if (e.type === 'dir') setDir(e.path);
                  else {
                    onPick({ path: e.path.replace(/\\/g, '/') });
                    onOpenChange(false);
                  }
                }}
              >
                {e.type === 'dir' ? <Folder className="size-3.5 shrink-0 text-accent" /> : <FileText className="size-3.5 shrink-0 text-faint" />}
                <span className={cn('min-w-0 flex-1 truncate', e.type === 'dir' ? 'font-medium' : 'text-muted')}>{e.name}</span>
                {e.size !== undefined && <span className="text-[11px] text-faint">{Math.ceil(e.size / 1024)} KB</span>}
              </button>
            </li>
          ))}
          {entries.length === 0 && <li className="px-3 py-3 text-[12px] text-faint">Empty folder</li>}
        </ul>
      )}
    </Modal>
  );
}
