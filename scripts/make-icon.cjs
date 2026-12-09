// Renders the Murmuration app icon (a flock of dots moving as one) (apps/desktop/build/icon.png, 512×512) from SVG with Electron's offscreen renderer.
// Usage: npx electron scripts/make-icon.cjs
// electron-builder derives the Windows .ico (16–256 px) from this PNG.
const { app, BrowserWindow } = require('electron');
const { mkdirSync, writeFileSync } = require('node:fs');
const { join } = require('node:path');

const SIZE = 512;
const svg = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 32 32" width="${SIZE}" height="${SIZE}">
  <defs>
    <linearGradient id="g" x1="0" y1="0" x2="1" y2="0"><stop offset="0" stop-color="#5aa9ff"/><stop offset="1" stop-color="#3ddc97"/></linearGradient>
    <linearGradient id="bg" x1="0" y1="0" x2="0" y2="1"><stop offset="0" stop-color="#17171c"/><stop offset="1" stop-color="#0b0b0e"/></linearGradient>
  </defs>
  <rect x="1" y="1" width="30" height="30" rx="7" fill="url(#bg)"/>
  <rect x="1.25" y="1.25" width="29.5" height="29.5" rx="6.8" fill="none" stroke="#ffffff" stroke-opacity="0.08" stroke-width="0.5"/>
  <g fill="url(#g)" opacity="0.45"><circle cx="9.10" cy="22.25" r="0.50"/><circle cx="11.85" cy="23.42" r="0.66"/><circle cx="14.60" cy="21.44" r="0.78"/><circle cx="17.35" cy="17.25" r="0.82"/><circle cx="20.10" cy="13.72" r="0.78"/><circle cx="22.85" cy="13.22" r="0.66"/><circle cx="25.60" cy="15.57" r="0.50"/></g>
  <g fill="url(#g)"><circle cx="5.00" cy="15.93" r="0.70"/><circle cx="7.75" cy="18.65" r="1.00"/><circle cx="10.50" cy="19.82" r="1.33"/><circle cx="13.25" cy="17.84" r="1.56"/><circle cx="16.00" cy="13.65" r="1.65"/><circle cx="18.75" cy="10.12" r="1.56"/><circle cx="21.50" cy="9.62" r="1.33"/><circle cx="24.25" cy="11.97" r="1.00"/><circle cx="27.00" cy="14.92" r="0.70"/></g>
</svg>`;

app.disableHardwareAcceleration();
app.whenReady().then(async () => {
  const win = new BrowserWindow({
    width: SIZE,
    height: SIZE,
    show: false,
    frame: false,
    transparent: true,
    backgroundColor: '#00000000',
    webPreferences: { offscreen: true, sandbox: true, contextIsolation: true },
  });
  const html = `<!doctype html><html><body style="margin:0;background:transparent;overflow:hidden">${svg}</body></html>`;
  await win.loadURL('data:text/html;charset=utf-8,' + encodeURIComponent(html));
  await new Promise((r) => setTimeout(r, 400));
  const image = await win.webContents.capturePage({ x: 0, y: 0, width: SIZE, height: SIZE });
  const out = join(__dirname, '..', 'apps', 'desktop', 'build');
  mkdirSync(out, { recursive: true });
  writeFileSync(join(out, 'icon.png'), image.resize({ width: SIZE, height: SIZE }).toPNG());
  writeFileSync(join(out, 'icon-256.png'), image.resize({ width: 256, height: 256, quality: 'best' }).toPNG());
  console.log('icon written to', out);
  app.quit();
});
