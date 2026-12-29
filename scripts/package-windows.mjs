import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { copyFileSync, createReadStream, existsSync, mkdirSync, readFileSync, readdirSync, renameSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

if (process.platform !== 'win32' || process.arch !== 'x64') throw new Error('Run this command on Windows x64.');

const project = fileURLToPath(new URL('../', import.meta.url));
const work = join(project, 'src-tauri', 'redistribute');
const runtime = join(work, 'node');
const output = join(project, 'release');
const nodeVersion = '26.15.1';
const nodeFolder = `node-v${nodeVersion}-win-x64`;
const nodeExeSha = 'b1ace379282a421fdd144e7b4b6870bec23daba268f8919e3405b307d7c5500e';
const nodeZipSha = 'd2547f11d5f9b9d227c73ae32ce7c47ea9acfdf1fe77421268909c5e0c37de1e';
const lock = readJson(join(project, 'package-lock.json'));
const options = { cwd: project, encoding: 'utf8', maxBuffer: 40 * 1024 * 1024 };

function readJson(path) {
  return JSON.parse(readFileSync(path, 'utf8'));
}

async function hashFile(path) {
  const hash = createHash('sha256');
  for await (const chunk of createReadStream(path)) hash.update(chunk);
  return hash.digest('hex');
}

async function prepareNode() {
  mkdirSync(runtime, { recursive: true });
  const executable = join(runtime, 'node.exe');
  if (existsSync(executable) && existsSync(join(runtime, 'LICENSE')) && await hashFile(executable) === nodeExeSha) return;

  const archive = join(work, nodeFolder + '.zip');
  if (!existsSync(archive) || await hashFile(archive) !== nodeZipSha) {
    const partial = archive + '.part';
    execFileSync('curl.exe', ['--fail', '--location', '--retry', '3', '--proto', '=https',
      '--proto-redir', '=https', '--output', partial,
      `https://nodejs.org/dist/v${nodeVersion}/${nodeFolder}.zip`], { ...options, stdio: 'inherit' });
    if (await hashFile(partial) !== nodeZipSha) throw new Error('The Node.js package failed its SHA-256 check.');
    renameSync(partial, archive);
  }

  execFileSync('tar.exe', ['-xf', archive, '-C', runtime, '--strip-components', '1',
    nodeFolder + '/node.exe', nodeFolder + '/LICENSE'], { ...options, stdio: 'inherit' });
  if (await hashFile(executable) !== nodeExeSha) throw new Error('The extracted Node.js executable failed verification.');
}

function notices(packageInfo, folder) {
  const files = readdirSync(folder, { withFileTypes: true })
    .filter(item => item.isFile() && /^(?:licen[sc]es?|copying|notice|ofl)(?:$|[._-])/i.test(item.name))
    .map(item => item.name);
  const repository = typeof packageInfo.repository === 'string' ? packageInfo.repository : packageInfo.repository?.url;
  return [
    `${packageInfo.name} ${packageInfo.version}`,
    packageInfo.license ?? 'See the upstream license and included notice.',
    repository ?? packageInfo.homepage ?? '',
    ...files.sort().flatMap(file => [file, readFileSync(join(folder, file), 'utf8')]),
  ].join('\n\n');
}

function prepareNotices() {
  const frontend = Object.entries(lock.packages)
    .filter(([path, entry]) => path.startsWith('node_modules/') && !entry.dev && !entry.link)
    .map(([path]) => {
      const folder = join(project, path);
      return notices(readJson(join(folder, 'package.json')), folder);
    });
  const dependencies = JSON.parse(execFileSync('cargo', ['metadata', '--format-version', '1',
    '--manifest-path', 'src-tauri/Cargo.toml', '--filter-platform', 'x86_64-pc-windows-msvc'], options));
  const native = dependencies.packages.filter(entry => entry.source)
    .map(entry => notices(entry, dirname(entry.manifest_path)));
  writeFileSync(join(work, 'THIRD-PARTY-NOTICES.txt'),
    ['Burger third-party notices. Node.js notices are provided separately.', ...frontend, ...native].join('\n\n----------------\n\n'));
}

await prepareNode();
prepareNotices();
execFileSync(process.execPath, [join(project, 'node_modules', '@tauri-apps', 'cli', 'tauri.js'),
  'build', '--target', 'x86_64-pc-windows-msvc', '--bundles', 'nsis', '--config', 'src-tauri/tauri.release.conf.json'],
{ ...options, stdio: 'inherit' });

const version = readJson(join(project, 'src-tauri', 'tauri.conf.json')).version;
const target = process.env.CARGO_TARGET_DIR ? resolve(process.env.CARGO_TARGET_DIR) : join(project, 'src-tauri', 'target');
const setupName = `Burger_${version}_x64-setup.exe`;
const setup = join(target, 'x86_64-pc-windows-msvc', 'release', 'bundle', 'nsis', setupName);
mkdirSync(output, { recursive: true });
copyFileSync(setup, join(output, setupName));
writeFileSync(join(output, 'SHA256SUMS.txt'), `${await hashFile(join(output, setupName))}  ${setupName}\n`);
console.log(`Built ${join(output, setupName)}`);
