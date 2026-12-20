/**
 * @file src/capability.mts
 * @description Native Capability entrypoint (`io.github.awesome-os.cap-electron`).
 */
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  app,
  BrowserWindow,
  clipboard,
  dialog,
  extractAsarToDir,
  inspectAsarArchive,
  ipcMain,
  Menu,
  MenuItem,
  MessageChannelMain,
  MessagePortMain,
  nativeImage,
  nativeTheme,
  net,
  packAsarArchive,
  powerMonitor,
  readAsarFile,
  readAsarHeader,
  resolveSharedChromeBinary,
  scanInstalledElectronApps,
  screen,
  session,
  shell,
  systemPreferences,
  WebContents,
  type BrowserWindowOptions,
} from './index.mts';

export {
  app,
  BrowserWindow,
  clipboard,
  dialog,
  extractAsarToDir,
  inspectAsarArchive,
  ipcMain,
  Menu,
  MenuItem,
  MessageChannelMain,
  MessagePortMain,
  nativeImage,
  nativeTheme,
  net,
  packAsarArchive,
  powerMonitor,
  readAsarFile,
  readAsarHeader,
  resolveSharedChromeBinary,
  scanInstalledElectronApps,
  screen,
  session,
  shell,
  systemPreferences,
  WebContents,
  type BrowserWindowOptions,
};

const root = join(dirname(fileURLToPath(import.meta.url)), '..');

export const capabilityManifest = JSON.parse(
  readFileSync(join(root, 'manifest.json'), 'utf8'),
) as Record<string, unknown>;

export function createElectronCapability() {
  return {
    'electron.resolveBinary': () => resolveSharedChromeBinary(),
    'electron.asar': {
      readHeader: readAsarHeader,
      readFile: readAsarFile,
      inspect: inspectAsarArchive,
      extractToDir: extractAsarToDir,
      pack: packAsarArchive,
      scanInstalled: scanInstalledElectronApps,
    },
    'electron.launch': async (options: BrowserWindowOptions & { url?: string; file?: string } = {}) => {
      const { url, file, ...winOpts } = options;
      const win = new BrowserWindow(winOpts);
      if (file) {
        await win.loadFile(file);
      } else if (url) {
        await win.loadURL(url);
      }
      return win;
    },
    'electron.version': () => String(capabilityManifest.version ?? '0.0.0'),
  };
}
