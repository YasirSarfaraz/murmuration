import { existsSync } from 'node:fs';
import { writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { app, BrowserWindow, dialog, ipcMain, nativeTheme, session, shell } from 'electron';
import { EngineHost } from './engine-host';

// Isolated profile for automated tests and side-by-side instances (never set in normal use).
if (process.env.ALIEN_USER_DATA_DIR) app.setPath('userData', process.env.ALIEN_USER_DATA_DIR);
else {
  // The app was called "Alien AI" before. An existing profile stays where it is: moving it would break the absolute
  // paths it stores (image attachments, isolated tool installs, account folders).
  const current = app.getPath('userData');
  const legacy = join(app.getPath('appData'), 'Alien AI');
  if (!existsSync(join(current, 'alien.db')) && existsSync(join(legacy, 'alien.db'))) app.setPath('userData', legacy);
}

const engine = new EngineHost();
let mainWindow: BrowserWindow | undefined;

if (!app.requestSingleInstanceLock()) {
  app.quit();
} else {
  app.on('second-instance', () => {
    if (mainWindow) {
      if (mainWindow.isMinimized()) mainWindow.restore();
      mainWindow.focus();
    }
  });
}

app.setAppUserModelId('app.murmuration.desktop');

function isSafeExternalUrl(url: string): boolean {
  try {
    const u = new URL(url);
    return u.protocol === 'https:' || u.protocol === 'http:' || u.protocol === 'mailto:';
  } catch {
    return false;
  }
}

function createWindow(): void {
  const dark = nativeTheme.shouldUseDarkColors;
  mainWindow = new BrowserWindow({
    width: 1480,
    height: 920,
    minWidth: 1080,
    minHeight: 660,
    show: false,
    title: 'Murmuration',
    backgroundColor: dark ? '#0b0f14' : '#f6f8fa',
    titleBarStyle: 'hidden',
    titleBarOverlay: { color: dark ? '#0b0f14' : '#f6f8fa', symbolColor: dark ? '#e6edf3' : '#0f1720', height: 38 },
    webPreferences: {
      preload: join(__dirname, '../preload/index.js'),
      sandbox: true,
      contextIsolation: true,
      nodeIntegration: false,
      webSecurity: true,
      spellcheck: false,
    },
  });
  mainWindow.once('ready-to-show', () => mainWindow?.show());

  // Navigation lock-down: the renderer never navigates away or opens windows; links go to the system browser.
  mainWindow.webContents.setWindowOpenHandler(({ url }) => {
    if (isSafeExternalUrl(url)) void shell.openExternal(url);
    return { action: 'deny' };
  });
  mainWindow.webContents.on('will-navigate', (event, url) => {
    const devUrl = process.env.ELECTRON_RENDERER_URL;
    if (devUrl && url.startsWith(devUrl)) return;
    event.preventDefault();
  });

  const query = process.env.ALIEN_E2E === '1' ? { e2e: '1' } : undefined;
  if (process.env.ELECTRON_RENDERER_URL) void mainWindow.loadURL(`${process.env.ELECTRON_RENDERER_URL}${query ? '?e2e=1' : ''}`);
  else void mainWindow.loadFile(join(__dirname, '../renderer/index.html'), query ? { query } : undefined);

  engine.onStatus((status) => mainWindow?.webContents.send('alien:engine-status', status));
}

function registerIpc(): void {
  ipcMain.handle('alien:connection', async () => {
    const c = await engine.current();
    return { port: c.port, token: c.uiToken };
  });
  ipcMain.handle('alien:select-folder', async (_e, title?: string) => {
    if (!mainWindow) return undefined;
    const res = await dialog.showOpenDialog(mainWindow, { title: title ?? 'Select a folder', properties: ['openDirectory', 'createDirectory'] });
    return res.canceled ? undefined : res.filePaths[0];
  });
  ipcMain.handle('alien:open-external', async (_e, url: string) => {
    if (!isSafeExternalUrl(url)) throw new Error('Blocked URL');
    await shell.openExternal(url);
  });
  ipcMain.handle('alien:show-item', (_e, path: string) => {
    if (typeof path === 'string' && path.length < 2000) shell.showItemInFolder(path);
  });
  ipcMain.handle('alien:set-theme', (_e, theme: 'dark' | 'light' | 'system') => {
    nativeTheme.themeSource = theme;
    const dark = nativeTheme.shouldUseDarkColors;
    mainWindow?.setTitleBarOverlay?.({ color: dark ? '#0b0f14' : '#f6f8fa', symbolColor: dark ? '#e6edf3' : '#0f1720' });
    mainWindow?.setBackgroundColor(dark ? '#0b0f14' : '#f6f8fa');
    return dark;
  });
  ipcMain.handle('alien:confirm', async (_e, options: { title: string; message: string; detail?: string; confirmLabel?: string; danger?: boolean }) => {
    if (!mainWindow) return false;
    const res = await dialog.showMessageBox(mainWindow, {
      type: options.danger ? 'warning' : 'question',
      title: options.title,
      message: options.message,
      detail: options.detail,
      buttons: [options.confirmLabel ?? 'Continue', 'Cancel'],
      defaultId: 1,
      cancelId: 1,
      noLink: true,
    });
    return res.response === 0;
  });

  // Save text the user exported (e.g. a session transcript) to a file they choose. Only text, only through the dialog.
  ipcMain.handle('alien:save-text', async (_e, options: { defaultName: string; content: string; filters?: { name: string; extensions: string[] }[] }) => {
    if (!mainWindow || typeof options?.content !== 'string' || options.content.length > 50 * 1024 * 1024) return null;
    const safeName = String(options.defaultName ?? 'export.txt').replace(/[\/:*?"<>|]/g, '_').slice(0, 120);
    const res = await dialog.showSaveDialog(mainWindow, { defaultPath: join(app.getPath('documents'), safeName), filters: options.filters });
    if (res.canceled || !res.filePath) return null;
    await writeFile(res.filePath, options.content, 'utf8');
    return res.filePath;
  });
}

app.whenReady().then(async () => {
  // Deny every device/permission request from web content (camera, notifications, …).
  session.defaultSession.setPermissionRequestHandler((_wc, _permission, callback) => callback(false));
  registerIpc();
  void engine.start().catch((err: Error) => {
    dialog.showErrorBox('Murmuration', `The engine could not start:\n${err.message}`);
  });
  createWindow();
  app.on('activate', () => {
    if (BrowserWindow.getAllWindows().length === 0) createWindow();
  });
});

let quitting = false;
app.on('before-quit', (event) => {
  if (quitting) return;
  event.preventDefault();
  quitting = true;
  void engine.stop().finally(() => app.quit());
});

app.on('window-all-closed', () => {
  app.quit();
});
