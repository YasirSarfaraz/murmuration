export {};

declare global {
  interface Window {
    alien: {
      connection(): Promise<{ port: number; token: string }>;
      selectFolder(title?: string): Promise<string | undefined>;
      openExternal(url: string): Promise<void>;
      showItem(path: string): Promise<void>;
      setTheme(theme: 'dark' | 'light' | 'system'): Promise<boolean>;
      confirm(options: { title: string; message: string; detail?: string; confirmLabel?: string; danger?: boolean }): Promise<boolean>;
      saveText(options: { defaultName: string; content: string; filters?: { name: string; extensions: string[] }[] }): Promise<string | null>;
      onEngineStatus(listener: (status: { state: string; message?: string }) => void): () => void;
      platform: string;
    };
  }
}
