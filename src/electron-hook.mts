/**
 * @file intersections/b8g-electron/electron-hook.mts
 * @description Zero-patch Node `module.registerHooks()` interceptor that redirects
 * `import ... from 'electron'` and `require('electron')` directly to our sovereign
 * `b8g-electron` shim (`Sectium 160` shared binary, 0 MB duplicated Electron).
 *
 * Usage:
 *   .\bin\node.ps1 --import ./intersections/b8g-electron/electron-hook.mts <entry.mts>
 */

import module from 'node:module';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const B8G_ELECTRON_URL = pathToFileURL(path.join(__dirname, 'index.mts')).href;

export function installB8gElectronHook(): void {
  if (typeof module.registerHooks !== 'function') return;
  module.registerHooks({
    resolve(specifier, context, nextResolve) {
      if (specifier === 'electron' || specifier === 'electron/main' || specifier === 'electron/common') {
        return {
          url: B8G_ELECTRON_URL,
          shortCircuit: true,
        };
      }
      return nextResolve(specifier, context);
    },
  });
}

installB8gElectronHook();
