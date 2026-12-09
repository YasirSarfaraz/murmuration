import { contextBridge, ipcRenderer } from 'electron';

/** The only surface the renderer gets: no Node, no filesystem, no shell. */
const api = {
  connection: (): Promise<{ port: number; token: string }> => ipcRenderer.invoke('alien:connection'),
  selectFolder: (title?: string): Promise<string | undefined> => ipcRenderer.invoke('alien:select-folder', title),
  openExternal: (url: string): Promise<void> => ipcRenderer.invoke('alien:open-external', url),
  showItem: (path: string): Promise<void> => ipcRenderer.invoke('alien:show-item', path),
  setTheme: (theme: 'dark' | 'light' | 'system'): Promise<boolean> => ipcRenderer.invoke('alien:set-theme', theme),
  confirm: (options: { title: string; message: string; detail?: string; confirmLabel?: string; danger?: boolean }): Promise<boolean> =>
    ipcRenderer.invoke('alien:confirm', options),
  saveText: (options: { defaultName: string; content: string; filters?: { name: string; extensions: string[] }[] }): Promise<string | null> =>
    ipcRenderer.invoke('alien:save-text', options),
  onEngineStatus: (listener: (status: { state: string; message?: string }) => void): (() => void) => {
    const handler = (_event: unknown, status: { state: string; message?: string }) => listener(status);
    ipcRenderer.on('alien:engine-status', handler);
    return () => ipcRenderer.removeListener('alien:engine-status', handler);
  },
  platform: process.platform,
};

contextBridge.exposeInMainWorld('alien', api);

export type AlienBridge = typeof api;
