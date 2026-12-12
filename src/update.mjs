import fs from 'node:fs';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { pipeline } from 'node:stream/promises';

const repository = 'bolifa556/ChatGPT-API';
const network = '网络问题，更新失败。请检查是否可以访问 GitHub。';
const invalid = '更新包校验失败，未替换程序。';
const platform = (process.platform === 'win32' ? 'win' : process.platform) + '-' + process.arch;
const read = file => JSON.parse(fs.readFileSync(file, 'utf8'));
const hash = bytes => createHash('sha256').update(bytes).digest('hex');
const run = (exe, args) => execFileSync(exe, args, { windowsHide: true, stdio: 'pipe', timeout: 90000 });

export function selectUpdate(release, current, target = platform) {
  const version = /^v(\d+\.\d+\.\d+)$/.exec(release.tag_name)?.[1];
  if (!version || release.draft || release.prerelease) throw new Error(invalid);
  const parts = current.split('.').map(Number);
  const change = version.split('.').map((value, i) => Number(value) - parts[i]).find(Boolean);
  if (!change || change < 0) return null;
  const name = target === 'win-x64' ? 'ChatGPT-API-Launcher-' + version + '-win-x64.zip'
    : 'ChatGPT-API-Provider-' + version + '-' + (target === 'darwin-arm64' ? 'macos-arm64.dmg' : target + '.tar.gz');
  const asset = release.assets.find(item => item.name === name);
  if (!asset) throw new Error('此版本没有适用于当前系统的安装包。');
  if (!/^sha256:[a-f0-9]{64}$/.test(asset.digest) || !(asset.size > 0)) throw new Error(invalid);
  return { version, name, size: asset.size, sha256: asset.digest.slice(7),
    url: 'https://github.com/' + repository + '/releases/download/v' + version + '/' + name };
}

export async function checkUpdate(current) {
  let release;
  try {
    const response = await fetch('https://api.github.com/repos/' + repository + '/releases/latest',
      { signal: AbortSignal.timeout(12000), headers: { 'user-agent': 'ChatGPT-API-Launcher/' + current } });
    if (!response.ok) throw new Error();
    release = await response.json();
  } catch { throw new Error(network); }
  return selectUpdate(release, current);
}

function checkedPath(root, relative) {
  if (!/^(?:(?:src|assets|install|runtime|node_modules|linux|macos)\/.+|package(?:-lock)?\.json|chatgpt-(?:official|api|apionly)\.vbs|Launch-ChatGPT\.ps1|Read-ApiKey\.ps1|安装\.cmd|控制台\.vbs)$/.test(relative))
    throw new Error(invalid);
  let file = root;
  for (const part of relative.split('/')) {
    if (!part || /[\\:\0]|[. ]$/.test(part) || /^(?:data|\.git|\.env)$/i.test(part)) throw new Error(invalid);
    file = path.join(file, part);
    if (fs.lstatSync(file, { throwIfNoEntry: false })?.isSymbolicLink()) throw new Error(invalid);
  }
  return file;
}

export function replaceProgram(root, release, stage, version, target = platform) {
  const manifest = read(path.join(release, 'release.json'));
  const product = target === 'win-x64' ? 'chatgpt-api-launcher' :
    target === 'darwin-arm64' ? 'chatgpt-apionly-provider' : 'chatgpt-api-provider';
  if (manifest.product !== product || manifest.platform !== target || manifest.version !== version ||
      manifest.schemaVersion !== 1 || !Array.isArray(manifest.files)) throw new Error(invalid);
  const seen = new Set(), changes = [];
  for (const entry of manifest.files) {
    const name = entry.path, src = checkedPath(path.join(release, 'payload'), name), dest = checkedPath(root, name);
    if (seen.has(name.toLowerCase()) || !fs.statSync(src).isFile()) throw new Error(invalid);
    seen.add(name.toLowerCase());
    const bytes = fs.readFileSync(src);
    if (bytes.length !== entry.bytes || hash(bytes) !== entry.sha256) throw new Error(invalid);
    if (name === 'package.json' && JSON.parse(bytes).version !== version) throw new Error(invalid);
    const old = fs.lstatSync(dest, { throwIfNoEntry: false });
    if (old && !old.isFile()) throw new Error(invalid);
    if (target === 'darwin-arm64' && name === 'runtime/node' && entry.mode !== 0o755) throw new Error(invalid);
    const needsExec = target === 'darwin-arm64' && entry.mode === 0o755 && !(old?.mode & 0o100);
    if (!needsExec && old?.size === bytes.length && hash(fs.readFileSync(dest)) === entry.sha256) continue;
    const temp = path.join(stage, 'new-' + changes.length);
    fs.writeFileSync(temp, bytes, { flag: 'wx', mode: entry.mode === 493 ? 0o755 : 0o644 });
    changes.push({ dest, temp, backup: old && path.join(stage, 'old-' + changes.length), name });
  }
  for (const required of ['package.json', 'src/shim.mjs', 'src/console.mjs', 'assets/console/index.html',
    target === 'win-x64' ? 'runtime/node.exe' : 'runtime/node']) if (!seen.has(required)) throw new Error(invalid);
  if (target === 'darwin-arm64' && ['macos/dmg/gui.mjs', 'macos/provider.mjs', 'macos/native.mjs', 'macos/platform.mjs'].some(name => !seen.has(name))) throw new Error(invalid);
  // Commit the version last. Only files listed in the verified payload participate.
  const applied = [];
  try {
    for (const item of changes.sort((a,b) => Number(a.name === 'package.json') - Number(b.name === 'package.json'))) {
      fs.mkdirSync(path.dirname(item.dest), { recursive: true });
      if (item.backup) {
        // Preserve the existing path until the new file is atomically renamed over it.
        if (target === 'darwin-arm64') fs.linkSync(item.dest, item.backup);
        else fs.renameSync(item.dest, item.backup);
      }
      applied.push(item);
      fs.renameSync(item.temp, item.dest);
    }
  } catch {
    let restored = true;
    for (const item of applied.reverse()) {
      try {
        if (item.backup) fs.renameSync(item.backup, item.dest);
        else fs.rmSync(item.dest, { force: true });
      } catch { restored = false; }
    }
    if (!restored) throw Object.assign(new Error('回滚未完成，已保留原文件于 ' + stage), { retain: true });
    throw new Error('无法替换程序文件。请检查目录权限或退出占用文件的进程后重试。');
  }
}

export async function installUpdate(root, update, currentVersion) {
  const stage = fs.mkdtempSync(path.join(root, '.update-'));
  const archive = path.join(stage, update.name);
  let mounted, retain = false;
  try {
    const digest = createHash('sha256');
    try {
      const response = await fetch(update.url, { signal: AbortSignal.timeout(180000) });
      if (!response.ok) throw new Error();
      await pipeline(response.body, async function* (chunks) {
        for await (const chunk of chunks) { digest.update(chunk); yield chunk; }
      }, fs.createWriteStream(archive, { flags: 'wx' }));
    } catch (e) {
      if (['ENOSPC','EACCES','EPERM'].includes(e.code)) throw new Error('无法写入安装目录，请检查剩余空间和目录权限。');
      throw new Error(network);
    }
    if (fs.statSync(archive).size !== update.size || digest.digest('hex') !== update.sha256) throw new Error(invalid);
    let bundle;
    if (process.platform === 'darwin') {
      const mount = path.join(stage, 'mount');
      fs.mkdirSync(mount);
      run('/usr/bin/hdiutil', ['attach', '-readonly', '-nobrowse', '-mountpoint', mount, archive]);
      mounted = mount;
      bundle = path.join(mount, 'chatgpt-console.app/Contents/Resources/release');
    } else {
      const tar = process.platform === 'win32' ? path.join(process.env.SystemRoot, 'System32/tar.exe') : '/usr/bin/tar';
      run(tar, ['-xf', archive, '-C', stage]);
      bundle = archive.replace(/\.(zip|tar\.gz)$/, '');
    }
    const commit = () => {
      if (currentVersion && read(path.join(root, 'package.json')).version !== currentVersion)
        throw new Error('版本已变化，请重新打开控制台。');
      replaceProgram(root, bundle, stage, update.version);
    };
    if (process.platform === 'darwin') {
      const { context, withLaunchLock } = await import('../macos/provider.mjs');
      await withLaunchLock(context(root), commit);
    } else commit();
  } catch (error) {
    retain = error.retain;
    if (error.cmd) throw new Error('无法解压安装包，请检查剩余空间和系统解压工具。');
    throw error;
  } finally {
    if (mounted) try { run('/usr/bin/hdiutil', ['detach', mounted]); } catch { retain = true; }
    if (!retain) try { fs.rmSync(stage, { recursive: true, force: true, maxRetries: 2 }); } catch {}
  }
}
