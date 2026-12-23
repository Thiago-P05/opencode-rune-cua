// install.ps1 and native/build.ps1 with every download and cargo faked. Nothing leaves the temp folder.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('..', import.meta.url));
const skip = process.platform !== 'win32';
const sha = (file) => createHash('sha256').update(readFileSync(file)).digest('hex').toUpperCase();

function powershell(script) {
  const out = spawnSync('powershell', ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-Command', script], { encoding: 'utf8', windowsHide: true });
  return { code: out.status, text: out.stdout + out.stderr };
}

// A release folder, a profile with an older install, and the installer away from any checkout.
function fixture(t) {
  const dir = mkdtempSync(join(tmpdir(), 'halo-install-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const release = join(dir, 'release');
  const data = join(dir, 'data');
  const plugin = join(data, 'plugins', 'opencode-rune-cua');
  const exe = join(data, 'plugin-data', 'opencode-rune-cua', 'opencode-rune-cua-overlay.exe');
  for (const path of [release, join(dir, 'bundle'), plugin, join(exe, '..')]) mkdirSync(path, { recursive: true });
  copyFileSync(join(root, 'install.ps1'), join(dir, 'install.ps1'));
  writeFileSync(join(plugin, 'plugin.toml'), 'old');
  writeFileSync(exe, 'old exe');
  writeFileSync(join(dir, 'bundle', 'plugin.toml'), 'new');
  writeFileSync(join(release, 'opencode-rune-cua-overlay.exe'), 'new exe');
  const zip = join(release, 'opencode-rune-cua-bundle.zip');
  powershell(`Compress-Archive -Path '${join(dir, 'bundle', '*')}' -DestinationPath '${zip}'`);
  writeFileSync(join(release, 'opencode-rune-cua-overlay.exe.sha256'), sha(join(release, 'opencode-rune-cua-overlay.exe')) + '\r\n');
  writeFileSync(zip + '.sha256', sha(zip) + '\r\n');
  const install = (flags = '') => powershell(`
    function Invoke-WebRequest { param($Uri, $OutFile, [switch]$UseBasicParsing)
      $file = Join-Path '${release}' ($Uri -split '/')[-1]
      if (-not (Test-Path $file)) { throw '404' }
      if ($OutFile) { Copy-Item $file $OutFile } else { @{ Content = [IO.File]::ReadAllBytes($file) } } }
    try { & '${join(dir, 'install.ps1')}' -Data '${data}' ${flags} } catch { "FAILED $_"; exit 1 }`);
  const installed = () => [readFileSync(join(plugin, 'plugin.toml'), 'utf8'), readFileSync(exe, 'utf8')];
  return { zip, install, installed, leftovers: () => readdirSync(join(exe, '..')) };
}

test('a verified release replaces the installed one', { skip }, (t) => {
  const f = fixture(t);
  const run = f.install();
  assert.equal(run.code, 0, run.text);
  assert.deepEqual(f.installed(), ['new', 'new exe']);
  assert.deepEqual(f.leftovers(), ['opencode-rune-cua-overlay.exe']);
});

test('a bundle that does not match its SHA-256, or has none, changes nothing', { skip }, (t) => {
  const f = fixture(t);
  writeFileSync(f.zip + '.sha256', '0'.repeat(64));
  let run = f.install();
  assert.equal(run.code, 1);
  assert.match(run.text, /SHA-256 mismatch/);
  assert.deepEqual(f.installed(), ['old', 'old exe']);
  rmSync(f.zip + '.sha256');
  run = f.install();
  assert.equal(run.code, 1);
  assert.match(run.text, /AllowUnverifiedBundle/);
  assert.deepEqual(f.installed(), ['old', 'old exe']);
  assert.deepEqual(f.leftovers(), ['opencode-rune-cua-overlay.exe']);
  // The way in for the releases that never published one.
  run = f.install('-Version v0.9.0 -AllowUnverifiedBundle');
  assert.equal(run.code, 0, run.text);
  assert.deepEqual(f.installed(), ['new', 'new exe']);
});

test('a failed cargo build installs nothing', { skip }, (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'halo-build-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const release = join(dir, 'target', 'release');
  mkdirSync(release, { recursive: true });
  writeFileSync(join(release, 'opencode-rune-cua-overlay.exe'), 'stale');
  const run = (code) => powershell(`
    $env:CARGO_TARGET_DIR = '${join(dir, 'target')}'
    function cargo { cmd /c exit ${code} }
    try { & '${join(root, 'native', 'build.ps1')}' -Data '${dir}' } catch { "FAILED $_"; exit 1 }`);
  const exe = join(dir, 'plugin-data', 'opencode-rune-cua', 'opencode-rune-cua-overlay.exe');
  const failed = run(101);
  assert.equal(failed.code, 1);
  assert.match(failed.text, /exit code 101/);
  assert.equal(existsSync(exe), false);
  assert.equal(run(0).code, 0);
  assert.equal(readFileSync(exe, 'utf8'), 'stale');
});

test('the release bundle carries every module the plugin loads', () => {
  const release = readFileSync(join(root, '.github/workflows/release.yml'), 'utf8');
  for (const file of ['app.js', 'init.js', 'overlay.js', 'targets.js']) assert.ok(release.includes(file), file);
  assert.match(release, /opencode-rune-cua-bundle\.zip\.sha256/);
});
