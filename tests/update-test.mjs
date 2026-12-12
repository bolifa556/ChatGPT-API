import { dispatch } from '../macos/dmg/gui.mjs';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { selectUpdate, checkUpdate, installUpdate, replaceProgram } from '../src/update.mjs';

const digest = data => createHash('sha256').update(data).digest('hex');
const names = {
  'win-x64': 'ChatGPT-API-Launcher-3.2.10-win-x64.zip',
  'darwin-arm64': 'ChatGPT-API-Provider-3.2.10-macos-arm64.dmg',
  'linux-x64': 'ChatGPT-API-Provider-3.2.10-linux-x64.tar.gz',
  'linux-arm64': 'ChatGPT-API-Provider-3.2.10-linux-arm64.tar.gz',
};
const release = { tag_name: 'v3.2.10', assets: Object.values(names).map(name => ({ name, size: 4, digest: 'sha256:' + digest('test') })) };
for (const [platform, name] of Object.entries(names)) {
  assert.equal(selectUpdate(release, '3.2.9', platform).name, name);
  assert.equal(selectUpdate(release, '3.2.10', platform), null);
  assert.equal(selectUpdate(release, '3.3.0', platform), null);
}
const root = fs.mkdtempSync(path.join(os.tmpdir(), 'launcher-update-'));
const bundle = path.join(root, 'bundle'), originalFetch = globalThis.fetch, rename = fs.renameSync;
const write = (file, text) => { fs.mkdirSync(path.dirname(file), { recursive: true }); fs.writeFileSync(file, text); };
const read = name => fs.readFileSync(path.join(root, name), 'utf8');
const manifest = { product: 'chatgpt-api-launcher', version: '3.2.10', platform: 'win-x64', schemaVersion: 1, files: [] };
function replace(files) {
  write(path.join(bundle, 'release.json'), JSON.stringify({ ...manifest, files }));
  replaceProgram(root, bundle, fs.mkdtempSync(path.join(root, 'stage-')), manifest.version, manifest.platform);
}
try {
  write(path.join(root, 'data/providers.json'), 'preserve');
  write(path.join(root, 'src/local.txt'), 'extra');
  for (const name of ['package.json','src/shim.mjs','src/console.mjs','assets/console/index.html','runtime/node.exe']) {
    const content = name === 'package.json' ? JSON.stringify({ version: manifest.version }) : 'new';
    write(path.join(root, name), 'old');
    write(path.join(bundle, 'payload', name), content);
    manifest.files.push({ path: name, bytes: content.length, sha256: digest(content) });
  }
  for (const name of ['data/providers.json', 'src/../data/providers.json', 'src/../../outside', 'src/shim.mjs']) {
    assert.throws(() => replace([...manifest.files, { ...manifest.files[1], path: name }]), /校验/);
  }
  assert.throws(() => replace([...manifest.files.slice(0,-1), { ...manifest.files.at(-1), sha256: digest('bad') }]), /校验/);
  fs.renameSync = (from, to) => {
    if (to === path.join(root, 'src/console.mjs') && path.basename(from).startsWith('new-')) throw Error('locked');
    return rename(from, to);
  };
  assert.throws(() => replace(manifest.files), /无法替换/);
  fs.renameSync = rename;
  for (const entry of manifest.files) assert.equal(read(entry.path), 'old');
  globalThis.fetch = async () => { throw Error('offline'); };
  await assert.rejects(checkUpdate('3.2.9'), /网络问题/);
  const update = selectUpdate(release, '3.2.9', 'win-x64');
  await assert.rejects(installUpdate(root, update), /网络问题/);
  globalThis.fetch = async () => new Response('oops');
  await assert.rejects(installUpdate(root, update), /校验/);
  assert(!fs.readdirSync(root).some(name => name.startsWith('.update-')));
  replace(manifest.files);
  assert.equal(JSON.parse(read('package.json')).version, '3.2.10');
  assert.equal(read('src/shim.mjs'), 'new');
  assert.equal(read('data/providers.json'), 'preserve');
  assert.equal(read('src/local.txt'), 'extra');
  // An older signed bundle must load the new entry and provider without rewriting itself.
  const resources = path.join(root, 'Launcher.app/Contents/Resources');
  const build = JSON.stringify({ version: '3.2.9', manifestSHA256: 'original' });
  write(path.join(resources, 'dmg-build.json'), build);
  Object.assign(manifest, { platform: 'darwin-arm64', product: 'chatgpt-apionly-provider' });
  manifest.files.pop();
  for (const [name, content] of Object.entries({
    'runtime/node': 'runtime', 'macos/native.mjs': 'native', 'macos/platform.mjs': 'platform',
    'macos/provider.mjs': 'export const version = "new provider";',
    'macos/dmg/gui.mjs': `import { version } from '../provider.mjs';
      export class Cancelled extends Error {}
      export function launchInstalled(root, args, updated) {
        if (args.includes('--cancel')) throw new Cancelled();
        return { root, args, updated, version };
      }`,
  })) {
    write(path.join(bundle, 'payload', name), content);
    manifest.files.push({ path: name, bytes: content.length, sha256: digest(content), mode: name === 'runtime/node' ? 0o755 : 0o644 });
  }
  write(path.join(root, 'package.json'), JSON.stringify({ version: '3.2.9' }));
  assert.throws(() => replace(manifest.files.slice(0, -1)), /校验/);
  assert.equal(JSON.parse(read('package.json')).version, '3.2.9');
  const runtime = manifest.files.find(file => file.path === 'runtime/node');
  runtime.mode = 0o644;
  assert.throws(() => replace(manifest.files), /校验/);
  runtime.mode = 0o755;
  write(path.join(root, 'macos/provider.mjs'), 'old provider');
  fs.renameSync = (from, to) => {
    if (to === path.join(root, 'package.json') && path.basename(from).startsWith('new-')) {
      assert.equal(JSON.parse(read('package.json')).version, '3.2.9');
      throw Error('locked');
    }
    return rename(from, to);
  };
  assert.throws(() => replace(manifest.files), /无法替换/);
  fs.renameSync = rename;
  assert.equal(read('macos/provider.mjs'), 'old provider');
  assert(!fs.existsSync(path.join(root, 'macos/dmg/gui.mjs')));
  replace(manifest.files);
  for (const mode of ['official', 'api', 'apionly', 'console']) {
    const args = ['--entry', mode, '--configure'];
    assert.deepEqual(await dispatch(resources, root, args), { root, args, updated: false, version: 'new provider' });
  }
  await dispatch(resources, root, ['--cancel']);
  assert.equal(read('data/providers.json'), 'preserve');
  assert.equal(fs.readFileSync(path.join(resources, 'dmg-build.json'), 'utf8'), build);
  fs.unlinkSync(path.join(root, 'macos/dmg/gui.mjs'));
  await assert.rejects(dispatch(resources, root, []), /不完整/);
  assert.equal(JSON.parse(read('package.json')).version, '3.2.10');
  console.log('Update selection, integrity, rollback and preservation passed');
} finally {
  fs.renameSync = rename;
  globalThis.fetch = originalFetch;
  fs.rmSync(root, { recursive: true, force: true });
}
