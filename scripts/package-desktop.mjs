import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { chmodSync, copyFileSync, createReadStream, existsSync, mkdirSync, readFileSync, readdirSync, renameSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const configurations = {
  'win32-x64': ['win-x64', 'x86_64-pc-windows-msvc', 'nsis', 'd2547f11d5f9b9d227c73ae32ce7c47ea9acfdf1fe77421268909c5e0c37de1e'],
  'darwin-arm64': ['darwin-arm64', 'aarch64-apple-darwin', 'dmg', '6c0bb15defe2f5ce840456c1fbb47a9e53a5783ae6a6da0014b73bb81f0d2d20'],
  'darwin-x64': ['darwin-x64', 'x86_64-apple-darwin', 'dmg', 'ebe87985d5839d0a8e44eadaab59b7beb8c06e5f76edd492c3f00c4859311fc9'],
  'linux-x64': ['linux-x64', 'x86_64-unknown-linux-gnu', 'deb', '382e7f8a496c242fcfa2063d23d7904cb5b0629a6cb059e26548f047511e41ae'],
};
const config = configurations[`${process.platform}-${process.arch}`];
if (!config) throw new Error('Build natively on a supported Windows, macOS, or Linux host.');
const [distribution, triple, bundle, archiveSha] = config;
const windows=process.platform==='win32';

const project = fileURLToPath(new URL('../', import.meta.url));
const work = join(project, 'src-tauri', 'redistribute');
const runtime = join(work, 'node');
const output = join(project, 'release');
const nodeVersion = '26.15.1';
const nodeFolder = `node-v${nodeVersion}-${distribution}`;
const nodeExeSha = 'b1ace379282a421fdd144e7b4b6870bec23daba268f8919e3405b307d7c5500e';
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
  const executable = join(runtime, windows?'node.exe':'node');
  if (windows && existsSync(executable) && existsSync(join(runtime, 'LICENSE')) && await hashFile(executable) === nodeExeSha) return;

  const archive = join(work, nodeFolder + (windows?'.zip':'.tar.xz'));
  if (!existsSync(archive) || await hashFile(archive) !== archiveSha) {
    const partial = archive + '.part';
    execFileSync(windows?'curl.exe':'curl', ['--fail', '--location', '--retry', '3', '--proto', '=https',
      '--proto-redir', '=https', '--output', partial,
      `https://nodejs.org/dist/v${nodeVersion}/${nodeFolder}${windows?'.zip':'.tar.xz'}`], { ...options, stdio: 'inherit' });
    if (await hashFile(partial) !== archiveSha) throw new Error('The Node.js package failed its SHA-256 check.');
    renameSync(partial, archive);
  }

  execFileSync(windows?'tar.exe':'tar', ['-xf', archive, '-C', runtime, '--strip-components', '1',
    nodeFolder + (windows?'/node.exe':'/bin/node'), nodeFolder + '/LICENSE'], { ...options, stdio: 'inherit' });
  if (windows && await hashFile(executable) !== nodeExeSha) throw new Error('The extracted Node.js executable failed verification.');
  if (!windows) {
    renameSync(join(runtime,'bin','node'),executable);
    chmodSync(executable,0o755);
  }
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
    '--manifest-path', 'src-tauri/Cargo.toml', '--filter-platform', triple], options));
  const native = dependencies.packages.filter(entry => entry.source)
    .map(entry => notices(entry, dirname(entry.manifest_path)));
  writeFileSync(join(work, 'THIRD-PARTY-NOTICES.txt'),
    ['Burger third-party notices. Node.js notices are provided separately.', ...frontend, ...native].join('\n\n----------------\n\n'));
}

await prepareNode();
prepareNotices();
const path=windows?'src-tauri/tauri.release.conf.json':'src-tauri/tauri.posix.release.conf.json';
execFileSync(process.execPath, [join(project, 'node_modules', '@tauri-apps', 'cli', 'tauri.js'),
  'build', '--target', triple, '--bundles', bundle, '--config', path],
{ ...options, stdio: 'inherit' });

const version = readJson(join(project, 'src-tauri', 'tauri.conf.json')).version;
const target = process.env.CARGO_TARGET_DIR ? resolve(process.env.CARGO_TARGET_DIR) : join(project, 'src-tauri', 'target');
const dir=join(target,triple,'release','bundle',bundle);
const extension=windows?'.exe':'.'+bundle;
const binary=readdirSync(dir).find(name=>name.endsWith(extension)&&name.includes(version));
if(!binary)throw new Error('Cargo finished without producing the requested installer.');
const setupName=windows?`Burger_${version}_x64-setup.exe`:`Burger-${version}-${distribution}${extension}`;
mkdirSync(output, { recursive: true });
copyFileSync(join(dir,binary), join(output, setupName));
writeFileSync(join(output, 'SHA256SUMS.txt'), `${await hashFile(join(output, setupName))}  ${setupName}\n`);
console.log(`Built ${join(output, setupName)}`);
