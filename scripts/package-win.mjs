// Packages the already-built app (electron-vite output in apps/desktop/out) into a Windows installer (NSIS) and a
// portable .exe with electron-builder, then prints each artifact with its size and SHA-256.
// Usage (repository root): npm run package:win            (x64)
//                          npm run package:win -- --arch arm64   (Windows on ARM; built here, not run here)
import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { createReadStream, existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { Arch, build, Platform } from 'electron-builder';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const appDir = join(root, 'apps', 'desktop');

if (!existsSync(join(appDir, 'out', 'main', 'index.js'))) {
  console.error('apps/desktop/out is missing — run "npm run build" first (package:win does this for you).');
  process.exit(1);
}

const sha256 = (file) =>
  new Promise((ok, fail) => {
    const hash = createHash('sha256');
    createReadStream(file).on('data', (d) => hash.update(d)).on('end', () => ok(hash.digest('hex'))).on('error', fail);
  });

const argIndex = process.argv.indexOf('--arch');
const arch = argIndex > 0 ? process.argv[argIndex + 1] : 'x64';
if (arch !== 'x64' && arch !== 'arm64') {
  console.error(`Unsupported --arch ${arch} (use x64 or arm64).`);
  process.exit(1);
}

// npm installs only the native binary for this machine. For an ARM64 package, fetch the matching prebuilt binary of
// the Credential Manager binding (same version) next to it; package.json and the lockfile are not changed.
if (arch === 'arm64') {
  const keyring = JSON.parse(execFileSync(process.execPath, ['-p', "JSON.stringify(require('@napi-rs/keyring/package.json'))"], { cwd: root, encoding: 'utf8' }));
  const name = '@napi-rs/keyring-win32-arm64-msvc';
  const target = join(root, 'node_modules', '@napi-rs', 'keyring-win32-arm64-msvc');
  if (!existsSync(join(target, 'package.json'))) {
    const tmp = mkdtempSync(join(tmpdir(), 'alien-arm64-'));
    const npm = process.platform === 'win32' ? 'npm.cmd' : 'npm';
    const tgz = execFileSync(npm, ['pack', `${name}@${keyring.version}`, '--pack-destination', tmp, '--silent'], { cwd: tmp, encoding: 'utf8', shell: process.platform === 'win32' }).trim().split(/\r?\n/).pop();
    mkdirSync(target, { recursive: true });
    execFileSync('tar', ['-xzf', join(tmp, tgz), '-C', target, '--strip-components=1']);
    rmSync(tmp, { recursive: true, force: true });
    console.log(`Fetched ${name}@${keyring.version} for the ARM64 package.`);
  }
}

const started = Date.now();
const artifacts = await build({
  projectDir: appDir,
  config: join(appDir, 'electron-builder.yml'),
  targets: Platform.WINDOWS.createTarget(['nsis', 'portable'], arch === 'arm64' ? Arch.arm64 : Arch.x64),
  publish: 'never',
});

const files = artifacts.filter((f) => /\.(exe|msi|zip|7z)$/i.test(f) && existsSync(f));
console.log(`\nBuilt in ${Math.round((Date.now() - started) / 1000)} s:`);
for (const f of files) {
  console.log(`  ${f}\n    ${(statSync(f).size / 1024 / 1024).toFixed(1)} MB  sha256 ${await sha256(f)}`);
}
const unpacked = join(dirname(files[0] ?? ''), arch === 'arm64' ? 'win-arm64-unpacked' : 'win-unpacked');
if (existsSync(unpacked)) console.log(`  unpacked app: ${unpacked} (${readdirSync(unpacked).length} entries)`);
