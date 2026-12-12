import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import crypto from 'node:crypto';
import { execFile, spawn } from 'node:child_process';
import { once } from 'node:events';
import { promisify } from 'node:util';
import { fileURLToPath, pathToFileURL } from 'node:url';

const run = promisify(execFile);
export const dialogScript = String.raw`
function run(argv) {
  var input = JSON.parse(argv[0]);
  var title = input.title || "chatgpt-apionly";
  ObjC.import("AppKit");
  var ui = $.NSApplication.sharedApplication;
  ui.setActivationPolicy($.NSApplicationActivationPolicyAccessory);
  var menu = $.NSMenu.alloc.initWithTitle("");
  var appItem = $.NSMenuItem.alloc.init;
  appItem.submenu = $.NSMenu.alloc.initWithTitle(title);
  menu.addItem(appItem);
  var editItem = $.NSMenuItem.alloc.init;
  editItem.submenu = $.NSMenu.alloc.initWithTitle("编辑");
  menu.addItem(editItem);
  [["剪切", "cut:", "x"], ["复制", "copy:", "c"], ["粘贴", "paste:", "v"], ["全选", "selectAll:", "a"]].forEach(function (entry) {
    var item = $.NSMenuItem.alloc.initWithTitleActionKeyEquivalent(entry[0], entry[1], entry[2]);
    item.keyEquivalentModifierMask = $.NSEventModifierFlagCommand;
    editItem.submenu.addItem(item);
  });
  ui.mainMenu = menu;
  ui.activateIgnoringOtherApps(true);
  var app = Application.currentApplication();
  app.includeStandardAdditions = true;
  try {
    if (input.kind === "settings") {
      var alert = $.NSAlert.alloc.init;
      alert.messageText = "API 设置";
      alert.informativeText = input.allowSkip ? "可现在填写，也可安装后通过控制台配置。" : "保存 API 地址和 Key。";
      alert.alertStyle = $.NSAlertStyleInformational;
      var content = $.NSView.alloc.initWithFrame($.NSMakeRect(0, 0, 460, 178));
      function label(text, y) {
        var view = $.NSTextField.labelWithString(text);
        view.frame = $.NSMakeRect(0, y, 460, 20);
        view.font = $.NSFont.systemFontOfSize(13);
        content.addSubview(view);
        return view;
      }
      label("API 地址", 150);
      var urlField = $.NSTextField.alloc.initWithFrame($.NSMakeRect(0, 116, 460, 28));
      urlField.stringValue = input.base || "";
      urlField.placeholderString = "https://api.example.com/v1";
      content.addSubview(urlField);
      label("API Key", 78);
      var keyField = $.NSSecureTextField.alloc.initWithFrame($.NSMakeRect(0, 44, 460, 28));
      keyField.placeholderString = input.hasKey ? "已保存，留空不变" : "输入 API Key";
      content.addSubview(keyField);
      var hint = label("Key 仅保存在本机。", 8);
      hint.textColor = $.NSColor.secondaryLabelColor;
      alert.accessoryView = content;
      var actions = ["save"];
      var saveButton = alert.addButtonWithTitle(input.allowSkip ? "保存并继续" : "保存");
      saveButton.keyEquivalent = "\r";
      if (input.allowSkip) { alert.addButtonWithTitle("跳过，稍后配置"); actions.push("skip"); }
      alert.addButtonWithTitle("粘贴 Key"); actions.push("paste");
      var cancelButton = alert.addButtonWithTitle("取消"); actions.push("cancel");
      cancelButton.keyEquivalent = "\u001b";
      alert.window.initialFirstResponder = input.base ? keyField : urlField;
      while (true) {
        var action = actions[Number(alert.runModal) - 1000];
        if (action === "skip") return JSON.stringify({ value: { skip: true } });
        if (action === "cancel" || !action) return JSON.stringify({ cancelled: true });
        if (action === "paste") {
          var clip = ObjC.unwrap($.NSPasteboard.generalPasteboard.stringForType($.NSPasteboardTypeString));
          if (typeof clip === "string") keyField.stringValue = clip;
          continue;
        }
        var base = ObjC.unwrap(urlField.stringValue).trim(), secret = ObjC.unwrap(keyField.stringValue).trim();
        if (!/^https?:\/\/\S+$/i.test(base) || (!secret && !input.hasKey) || /[\r\n]/.test(secret)) {
          alert.informativeText = "请填写有效的 API 地址和 Key，或选择稍后配置。";
          continue;
        }
        return JSON.stringify({ value: { base: base, key: secret } });
      }
    }
    if (input.kind === "prompt") {
      var value = input.value || "";
      while (true) {
        var result = app.displayDialog(input.message, {
          withTitle: title,
          defaultAnswer: value,
          hiddenAnswer: Boolean(input.hidden),
          buttons: ["取消", "粘贴", "确定"],
          defaultButton: "确定",
          cancelButton: "取消"
        });
        if (result.buttonReturned !== "粘贴") return JSON.stringify({ value: result.textReturned });
        // Read only after the user clicks Paste; the key never enters process arguments.
        var pasted = ObjC.unwrap($.NSPasteboard.generalPasteboard.stringForType($.NSPasteboardTypeString));
        value = typeof pasted === "string" ? pasted : result.textReturned;
      }
    }
    app.displayAlert(title, { message: input.message, as: input.kind === "info" ? "informational" : "critical", buttons: ["好"] });
    return JSON.stringify({ ok: true });
  } catch (error) {
    if (error.errorNumber === -128 || String(error).indexOf("(-128)") >= 0) return JSON.stringify({ cancelled: true });
    throw error;
  }
}
`;
export class Cancelled extends Error {}
export async function dialog(input) {
  // Passwords are returned through a private pipe, never passed in argv.
  const { stdout } = await run('/usr/bin/osascript', ['-l', 'JavaScript', '-e', dialogScript, JSON.stringify(input)], {
    encoding: 'utf8', timeout: 600000, maxBuffer: 128 * 1024,
  });
  const result = JSON.parse(stdout.trim());
  if (result.cancelled) throw new Cancelled();
  return result.value;
}
export function defaultInstallDirectory(home = os.homedir()) {
  return path.join(home, 'Library/Application Support/chatgpt-apionly');
}
async function modules(release) {
  const load = relative => import(pathToFileURL(path.join(release, 'payload/macos', relative)).href);
  const [provider, installer] = await Promise.all([load('provider.mjs'), load('install.mjs')]);
  return { provider, installer };
}
export async function prepareInstallation(releaseArg, destinationArg) {
  const { provider, installer } = await modules(releaseArg);
  const release = installer.canonicalPath(releaseArg), destination = installer.canonicalPath(destinationArg);
  const ctx = provider.context(destination);
  if (destination === path.parse(destination).root || destination === installer.canonicalPath(os.homedir()) ||
      destination === release || destination.startsWith(release + path.sep) || release.startsWith(destination + path.sep)) {
    throw new Error('Choose a separate program directory, outside the application bundle.');
  }
  const manifestBytes = fs.readFileSync(path.join(release, 'release.json'));
  const manifestHash = crypto.createHash('sha256').update(manifestBytes).digest('hex');
  const marker = path.join(ctx.data, 'state/dmg-package.json');
  const previous = provider.readJson(marker);
  const installedVersion = provider.readJson(path.join(destination, 'package.json'))?.version;
  const bundledVersion = JSON.parse(manifestBytes).version;
  const newer = installedVersion && installedVersion.localeCompare(bundledVersion, 'en', { numeric: true }) > 0;
  if ((newer || (installedVersion === bundledVersion && previous?.manifestHash === manifestHash)) &&
      fs.existsSync(path.join(destination, 'macos/dmg/gui.mjs')) && fs.existsSync(ctx.node) &&
      fs.existsSync(path.join(destination, 'macos/provider.mjs'))) {
    return { ctx, provider, updated: false };
  }
  provider.requireClosedClient();
  const { manifest, copies } = installer.verifyRelease(release, destination, 'arm64');
  await provider.stopRouter(ctx);
  fs.mkdirSync(destination, { recursive: true, mode: 0o700 });
  for (const { target, bytes, mode } of copies) {
    fs.mkdirSync(path.dirname(target), { recursive: true });
    const temporary = target + '.' + crypto.randomUUID() + '.tmp';
    try { fs.writeFileSync(temporary, bytes, { mode }); fs.renameSync(temporary, target); }
    finally { try { fs.unlinkSync(temporary); } catch {} }
  }
  fs.mkdirSync(ctx.data, { recursive: true, mode: 0o700 });
  fs.chmodSync(ctx.data, 0o700);
  provider.atomic(marker, { version: manifest.version, manifestHash });
  const shellQuote = value => "'" + value.replaceAll("'", "'\\''") + "'";
  provider.atomic(path.join(destination, '控制台.command'), '#!/bin/sh\nset -eu\nexec ' + shellQuote(ctx.node) + ' ' + shellQuote(path.join(destination, 'src/console.mjs')) + '\n', 0o755);
  fs.chmodSync(path.join(destination, '控制台.command'), 0o755);
  return { ctx, provider, updated: true };
}
export const entryTitles = { official: 'chatgpt-official', api: 'chatgpt-api', apionly: 'chatgpt-apionly', console: 'ChatGPT API 控制台' };
export function entryArguments(args) {
  const index = args.indexOf('--entry');
  const entryMode = index < 0 ? 'apionly' : args[index + 1];
  if (!entryTitles[entryMode] || index >= 0 && args.indexOf('--entry', index + 1) >= 0) throw new Error('Unknown launcher entry.');
  return { entryMode, args: index < 0 ? args : [...args.slice(0, index), ...args.slice(index + 2)] };
}
export async function requestSettings(current, ask = dialog, entryMode = 'apionly', unavailable = false) {
  const title = entryTitles[entryMode];
  const base = await ask({ kind: 'prompt', title, message: (unavailable ? '当前自定义 API 不可用。取消保留原配置。\n' : '') + '请输入自定义 API 基础 URL', value: current.BASE_URL || '' });
  const answer = await ask({ kind: 'prompt', title, message: current.API_KEY ? '请输入 API Key（Command+V 或“粘贴”按钮）；留空保留原密钥' : '请输入 API Key（Command+V 或“粘贴”按钮）', hidden: true });
  return { base, key: answer || current.API_KEY || '' };
}
export async function requestInstallationSettings(current, ask = dialog, allowSkip = true) {
  const result = await ask({ kind: 'settings', title: 'ChatGPT API 安装', base: current.BASE_URL || '', hasKey: Boolean(current.API_KEY), allowSkip });
  if (result?.skip && allowSkip) return { skip: true };
  if (!result || result.skip) throw new Cancelled();
  const key = result.key?.trim() || current.API_KEY || '';
  if (!key || /[\r\n\0]/.test(key)) throw new Error('请输入有效的 API Key。');
  return { base: result.base, key };
}
export async function recoverSettings(ctx, provider, ask = dialog, entryMode = 'apionly') {
  let values;
  try { values = await requestSettings(provider.userSettings(ctx), ask, entryMode, true); }
  catch (error) { if (error instanceof Cancelled) return false; throw error; }
  await configureProvider(ctx, provider, values);
  return true;
}
export async function configureProvider(ctx, provider, values) {
  if (values.skip) return provider.configure(ctx, false, false, { skipApi: true });
  const names = ['CHATGPT_API_BASE_URL','CHATGPT_API_KEY'];
  const saved = Object.fromEntries(names.map(name => [name, process.env[name]]));
  try {
    process.env.CHATGPT_API_BASE_URL = values.base;
    process.env.CHATGPT_API_KEY = values.key;
    return await provider.configure(ctx, false, false);
  } finally {
    for (const [name, value] of Object.entries(saved)) {
      if (value === undefined) delete process.env[name]; else process.env[name] = value;
    }
  }
}
// The signed app stays in place. Only its installer is needed on first run.
export async function dispatch(resources, root, args) {
  const build = JSON.parse(fs.readFileSync(path.join(resources, 'dmg-build.json'), 'utf8'));
  const gui = path.join(root, 'macos/dmg/gui.mjs');
  let version, updated = false;
  try { version = JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8')).version; } catch {}
  const order = version ? version.localeCompare(build.version, 'en', { numeric: true }) : -1;
  let ready = order > 0;
  if (order === 0) {
    try {
      const marker = JSON.parse(fs.readFileSync(path.join(root, 'data/state/dmg-package.json'), 'utf8'));
      ready = marker.manifestHash === build.manifestSHA256;
    } catch {}
  }
  if (!ready || !fs.existsSync(gui) || !fs.existsSync(path.join(root, 'runtime/node')) ||
      !fs.existsSync(path.join(root, 'macos/provider.mjs'))) {
    if (order > 0) throw new Error('已安装的新版启动器文件不完整，请用最新的 DMG 重新安装。');
    ({ updated } = await prepareInstallation(path.join(resources, 'release'), root));
  }
  const current = await import(pathToFileURL(gui).href);
  try { return await current.launchInstalled(root, args, updated); }
  catch (error) { if (!(error instanceof current.Cancelled)) throw error; }
}

export async function launchInstalled(root, args, updated) {
  process.env.CHATGPT_API_ROOT = root;
  const selected = entryArguments(args); args = selected.args;
  if (selected.entryMode === 'console') {
    // Finder's app process finishes after dispatching the installed helper.
    // The browser page owns the helper's lifetime outside the .app bundle.
    const console = spawn(path.join(root, 'runtime/node'), [path.join(root, 'src/console.mjs')], { detached: true, stdio: 'ignore' });
    await once(console, 'spawn');
    console.unref();
    return;
  }
  const provider = await import('../provider.mjs');
  const ctx = provider.context(root);
  const current = selected.entryMode === 'official' ? null : provider.userSettings(ctx);
  if (current && (!current.BASE_URL || !current.API_KEY || args.includes('--configure'))) {
    if (!updated && !args.includes('--configure')) {
      const { requireApiConfiguration } = await import(pathToFileURL(path.join(ctx.root, 'src/settings.mjs')).href);
      requireApiConfiguration(ctx.root);
    }
    provider.requireClosedClient();
    const values = await requestInstallationSettings(current, dialog, updated);
    await configureProvider(ctx, provider, values);
    if (values.skip) {
      await dialog({ kind: 'info', title: '安装完成', message: '程序已安装。可稍后打开 ChatGPT API 控制台添加 API；官方入口不需要 API 配置。' });
      return;
    }
  }
  await provider.main(['launch', '--entry', selected.entryMode, ...args.filter(arg => arg !== '--configure')], {
    recoverGateway: () => recoverSettings(ctx, provider, dialog, selected.entryMode),
  });
}
if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  const resources = path.dirname(fileURLToPath(import.meta.url));
  const start = async () => {
    if (process.platform !== 'darwin' || process.arch !== 'arm64') throw new Error('This app requires an Apple Silicon Mac.');
    return dispatch(resources, defaultInstallDirectory(), process.argv.slice(2));
  };
  start().catch(async error => {
    if (error instanceof Cancelled) return;
    let message = error.message || String(error);
    try {
      const { provider } = await modules(path.join(path.dirname(fileURLToPath(import.meta.url)), 'release'));
      const key = provider.readSettings(provider.context(defaultInstallDirectory())).API_KEY;
      if (key) message = message.replaceAll(key, '[redacted]');
    } catch {}
    let title; try { title = entryTitles[entryArguments(process.argv.slice(2)).entryMode]; } catch {}
    try { await dialog({ kind: 'error', title, message }); } catch { process.stderr.write(message + '\n'); }
    process.exitCode = 1;
  });
}
