import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  capabilityManifest,
  createElectronCapability,
} from '../src/capability.mts';
import {
  app,
  clipboard,
  extractAsarToDir,
  inspectAsarArchive,
  ipcMain,
  Menu,
  MessageChannelMain,
  nativeImage,
  nativeTheme,
  packAsarArchive,
  readAsarFile,
  scanInstalledElectronApps,
  screen,
  session,
  systemPreferences,
} from '../src/index.mts';
import {
  checkAdmissibility,
  buildSanitizedPowerOnEnv,
} from '../src/runtime-stubs.mts';
import {
  SovereignAiHostBridge,
  createSovereignGlobalAiPreloadScript,
  isErrorLikePrompt,
} from '../src/global-ai-shim.mts';

test('manifest declares expected capability id, kinds, requires, and provides', () => {
  assert.equal(capabilityManifest.id, 'io.github.awesome-os.cap-electron');
  assert.equal(capabilityManifest.isolation, 'section');
  assert.equal(capabilityManifest.prebuilt, 'prebuilt/manifest');
  assert.deepEqual(capabilityManifest.kinds, ['runtime', 'desktop', 'electron']);
  assert.deepEqual(capabilityManifest.requires, ['io.github.awesome-os.cap-chromium-content']);
  assert.deepEqual(capabilityManifest.provides, [
    'electron.resolveBinary',
    'electron.asar',
    'electron.launch',
    'electron.version',
  ]);
});

test('createElectronCapability exposes all provided operations', () => {
  const cap = createElectronCapability();
  assert.equal(typeof cap['electron.resolveBinary'], 'function');
  assert.equal(typeof cap['electron.launch'], 'function');
  assert.equal(typeof cap['electron.version'], 'function');
  assert.equal(typeof cap['electron.asar'].readHeader, 'function');
  assert.equal(typeof cap['electron.asar'].readFile, 'function');
  assert.equal(typeof cap['electron.asar'].inspect, 'function');
  assert.equal(typeof cap['electron.asar'].extractToDir, 'function');
  assert.equal(typeof cap['electron.asar'].pack, 'function');
  assert.equal(typeof cap['electron.asar'].scanInstalled, 'function');
  assert.equal(cap['electron.version'](), capabilityManifest.version);
});

test('ASAR packer, O(header) inspector, reader, extractor, and app scanner round-trip', () => {
  const sandbox = mkdtempSync(join(tmpdir(), 'cap-electron-asar-'));
  try {
    const appDir = join(sandbox, 'MockElectronApp');
    const asarPath = join(appDir, 'resources', 'app.asar');

    packAsarArchive(
      {
        'package.json': JSON.stringify({
          name: 'mock-electron-app',
          version: '2.4.0',
          main: 'dist/main.js',
        }),
        'dist/main.js': 'export const ok = true;\n',
        'renderer/index.html': '<!doctype html><h1>Hello Awesome-OS</h1>',
        'native/addon.node': Buffer.from([0x4d, 0x5a, 0x90, 0x00]),
      },
      asarPath,
    );

    const info = inspectAsarArchive(asarPath);
    assert.equal(info.packageName, 'mock-electron-app');
    assert.equal(info.packageVersion, '2.4.0');
    assert.equal(info.mainEntry, 'dist/main.js');
    assert.equal(info.totalFiles, 4);
    assert.deepEqual(info.nativeAddons, ['native/addon.node']);

    const htmlBuf = readAsarFile(asarPath, 'renderer/index.html');
    assert.equal(htmlBuf.toString('utf8'), '<!doctype html><h1>Hello Awesome-OS</h1>');

    const stageDir = join(sandbox, 'staged');
    const extracted = extractAsarToDir(asarPath, stageDir);
    assert.equal(extracted.extractedFiles, 4);
    assert.equal(extracted.mainFile, join(stageDir, 'dist', 'main.js'));
    assert.equal(readFileSync(extracted.mainFile!, 'utf8'), 'export const ok = true;\n');

    const discovered = scanInstalledElectronApps([sandbox], 2);
    assert.equal(discovered.length, 1);
    assert.equal(discovered[0]?.packageName, 'mock-electron-app');
    assert.equal(discovered[0]?.nativeAddonCount, 1);
  } finally {
    rmSync(sandbox, { recursive: true, force: true });
  }
});

test('app and ipcMain handle/invoke/send lifecycle works standalone', async () => {
  await app.whenReady();
  assert.equal(app.isReady(), true);
  app.setName('cap-electron-test');
  assert.equal(app.getName(), 'cap-electron-test');

  ipcMain.handle('test:echo', async (_evt, val: string) => `echo:${val}`);
  const result = await ipcMain._dispatchInvoke({} as any, 'test:echo', ['hello']);
  assert.equal(result, 'echo:hello');
  ipcMain.removeHandler('test:echo');
});

test('desktop shims (Menu, screen, theme, session, clipboard, nativeImage, MessageChannelMain)', async () => {
  const menu = Menu.buildFromTemplate([
    { id: 'file', label: 'File', submenu: [{ id: 'open', label: 'Open' }] },
  ]);
  Menu.setApplicationMenu(menu);
  assert.equal(Menu.getApplicationMenu()?.getMenuItemById('open')?.label, 'Open');

  const display = screen.getPrimaryDisplay();
  assert.ok(display.bounds.width > 0);
  assert.ok(display.bounds.height > 0);

  nativeTheme.themeSource = 'dark';
  assert.equal(nativeTheme.shouldUseDarkColors, true);
  assert.equal(systemPreferences.isDarkMode(), true);
  assert.equal(await session.fromPartition('persist:test').resolveProxy('https://example.com'), 'DIRECT');

  clipboard.writeText('awesome-os');
  assert.equal(clipboard.readText(), 'awesome-os');
  assert.deepEqual(clipboard.availableFormats(), ['text/plain']);
  clipboard.clear();

  const img = nativeImage.createFromBuffer(Buffer.from([1, 2, 3, 4]), { width: 2, height: 2 });
  assert.equal(img.isEmpty(), false);
  assert.deepEqual(img.getSize(), { width: 2, height: 2 });

  const ch = new MessageChannelMain();
  const received = await new Promise<unknown>((resolve) => {
    ch.port2.once('message', (evt: { data: unknown }) => resolve(evt.data));
    ch.port2.start();
    ch.port1.postMessage({ ping: 42 });
  });
  ch.port1.close();
  ch.port2.close();
  assert.deepEqual(received, { ping: 42 });
});

test('runtime stubs check admissibility and sanitize power-on env', () => {
  const target = {
    boundary: 'host-posix',
    display: 'interactive-fg' as const,
    lifetime: 'window-bound',
    transport: 'cdp-pipe',
    capability: { tenantId: 't', scopes: [], epoch: 1, privateData: false },
    locality: 'local-arena',
  };
  const headlessCaller = { ...target, display: 'headless' as const };
  const res = checkAdmissibility(target, headlessCaller);
  assert.equal(res.admissible, false);
  assert.equal(res.violations[0]?.invariant, 'VISUAL_REACHABILITY');

  const env = buildSanitizedPowerOnEnv({
    PATH: '/usr/bin',
    NODE_OPTIONS: '--inspect',
    ELECTRON_RUN_AS_NODE: '1',
  });
  assert.equal(env.PATH, '/usr/bin');
  assert.equal(env.NODE_OPTIONS, undefined);
  assert.equal(env.ELECTRON_RUN_AS_NODE, undefined);
});

test('sovereign globalThis.ai bridge handles capabilities, auto-fix, and preload syntax', () => {
  const bridge = new SovereignAiHostBridge();
  assert.equal(bridge.capabilities().closedGoogleDlls, 0);
  assert.equal(isErrorLikePrompt('Error: listen EADDRINUSE'), true);
  assert.equal(isErrorLikePrompt('Summarize Awesome-OS memory arenas'), false);

  const fixed = bridge.prompt('Error: listen EADDRINUSE: address already in use');
  assert.equal(fixed.model, 'lumiBERT-local');
  assert.match(fixed.text, /AUTO_FIXED:EADDRINUSE/);

  const script = createSovereignGlobalAiPreloadScript('cap-electron:ai');
  assert.doesNotThrow(() => new Function(script));
  assert.ok(script.includes('"cap-electron:ai"'));
});
