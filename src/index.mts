/**
 * B8G-Electron — Zero-Copy Shared-Sectium Electron Compatibility Shell.
 *
 * Runs Electron-API desktop apps (`app`, `BrowserWindow`, `ipcMain`, `ipcRenderer`,
 * `contextBridge`, `preload`, `shell`) directly on ONE shared sovereign **Sectium**
 * core open-source engine binary (`E:\b8g-chromium-real\src\out\B8gRelease\sectium.exe`,
 * with automatic fallback to `chrome.exe` / system browsers):
 *   - 0 MB duplicated engine binary per app
 *   - Zero C++ patches inside Sectium/Chromium
 *   - Sub-millisecond bi-directional IPC via CDP `Runtime.addBinding` + `Page.addScriptToEvaluateOnNewDocument`
 */
import { EventEmitter } from 'node:events';
import { spawn, type ChildProcess } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync, statSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import type { Readable, Writable } from 'node:stream';
import { pathToFileURL } from 'node:url';
import {
  buildSanitizedPowerOnEnv,
  CdpPipeTransport,
  checkAdmissibility,
  detectCurrentCallerContext,
  emitDevOpsEvent,
  getSectiumDevicePipePath,
  SectiumDeviceClient,
  SectiumDeviceOfflineError,
  type AdmissibilityResult,
  type ExecutionContext,
} from './runtime-stubs.mts';

export interface SectiumDeviceProbeResult {
  online: boolean;
  pipePath: string;
  errorCode?: 'DEVICE_OFFLINE';
}

export async function probeSectiumDevice(
  pipePath?: string,
  timeoutMs = 500,
): Promise<SectiumDeviceProbeResult> {
  const resolvedPipePath = getSectiumDevicePipePath(pipePath);
  const client = new SectiumDeviceClient({ pipePath: resolvedPipePath, timeoutMs });
  try {
    await client.ping();
    return { online: true, pipePath: resolvedPipePath };
  } catch (err) {
    if (err instanceof SectiumDeviceOfflineError && err.code === 'DEVICE_OFFLINE') {
      return { online: false, pipePath: resolvedPipePath, errorCode: 'DEVICE_OFFLINE' };
    }
    return { online: false, pipePath: resolvedPipePath };
  }
}

export const B8G_ELECTRON_WINDOW_CONTEXT: ExecutionContext = {
  boundary: process.platform === 'win32' ? 'host-win32' : 'host-posix',
  display: 'interactive-fg',
  lifetime: 'window-bound',
  transport: 'cdp-pipe',
  capability: {
    tenantId: 'local-user',
    scopes: ['electron:window'],
    epoch: 1,
    privateData: true,
  },
  locality: 'local-arena',
};

export function checkElectronWindowAdmissibility(
  callerCtx: ExecutionContext = detectCurrentCallerContext(),
  opts?: {
    readonly strict?: boolean;
    readonly warn?: (message: string) => void;
  },
): AdmissibilityResult {
  const result = checkAdmissibility(B8G_ELECTRON_WINDOW_CONTEXT, callerCtx);
  const strict = opts?.strict === true || process.env.B8G_CONTEXT_STRICT === '1';

  for (const v of result.violations) {
    if (v.invariant === 'VISUAL_REACHABILITY') {
      const advisory = `[B8G ContextAlgebra] VISUAL_REACHABILITY: ${v.message}`;
      const emitted = emitDevOpsEvent(
        {
          severity: 'P2',
          domain: 'context-algebra',
          source: 'b8g-electron',
          code: v.invariant,
          message: v.message,
          minPersona: 'devops',
          emitConsole: !opts?.warn,
        },
        callerCtx,
      );
      if (emitted && opts?.warn) {
        opts.warn(advisory);
      }
      if (strict) {
        throw new Error(advisory);
      }
    }
  }
  return result;
}

const DEFAULT_CHROME_CANDIDATES = [
  process.env.SECTIUM_PATH,
  'D:\\Sectium\\sectium.exe',
  'E:\\b8g-chromium-real\\src\\out\\B8gRelease\\sectium.exe',
  process.env.B8G_CHROME_PATH,
  'E:\\b8g-chromium-real\\src\\out\\B8gRelease\\chrome.exe',
  'E:\\b8g-chromium-real\\src\\out\\B8gRelease\\b8g_chrome.exe',
  'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe',
  'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe',
].filter(Boolean) as string[];

function isMidBuildComponentDir(binPath: string): boolean {
  const dir = dirname(binPath);
  if (existsSync(join(dir, '.ninja_lock'))) return true;
  const baseDll = join(dir, 'base.dll');
  if (existsSync(baseDll)) {
    try {
      if (statSync(baseDll).mtimeMs > statSync(binPath).mtimeMs + 5000) return true;
    } catch {
      return false;
    }
  }
  return false;
}

export function resolveSharedChromeBinary(): string {
  for (const c of DEFAULT_CHROME_CANDIDATES) {
    if (!existsSync(c)) continue;
    // Skip active/partial component builds (e.g. Sectium mid-ninja) unless explicitly forced via env
    const isExplicitEnv = c === process.env.SECTIUM_PATH || c === process.env.B8G_CHROME_PATH;
    if (!isExplicitEnv && isMidBuildComponentDir(c)) continue;
    return c;
  }
  throw new Error(
    `[b8g-electron] No shared Chromium binary found. Checked:\n${DEFAULT_CHROME_CANDIDATES.join('\n')}`,
  );
}

// ---------------------------------------------------------------------------
// ipcMain
// ---------------------------------------------------------------------------

export interface IpcMainEvent {
  sender: WebContents;
  reply: (channel: string, ...args: unknown[]) => void;
}

export interface IpcMainInvokeEvent {
  sender: WebContents;
}

type InvokeHandler = (event: IpcMainInvokeEvent, ...args: any[]) => any | Promise<any>;

class IpcMainImpl extends EventEmitter {
  private handlers = new Map<string, InvokeHandler>();

  handle(channel: string, listener: InvokeHandler): void {
    this.handlers.set(channel, listener);
  }

  removeHandler(channel: string): void {
    this.handlers.delete(channel);
  }

  async _dispatchInvoke(sender: WebContents, channel: string, args: unknown[]): Promise<unknown> {
    const fn = this.handlers.get(channel);
    if (!fn) {
      throw new Error(`No handler registered for IPC channel '${channel}'`);
    }
    return await fn({ sender }, ...args);
  }

  _dispatchSend(sender: WebContents, channel: string, args: unknown[]): void {
    const event: IpcMainEvent = {
      sender,
      reply: (replyChannel: string, ...replyArgs: unknown[]) => {
        sender.send(replyChannel, ...replyArgs);
      },
    };
    this.emit(channel, event, ...args);
  }
}

export const ipcMain = new IpcMainImpl();

// ---------------------------------------------------------------------------
// app
// ---------------------------------------------------------------------------

class AppImpl extends EventEmitter {
  private ready = true;
  private appName = 'b8g-electron-app';
  private appVersion = '1.0.0';

  isReady(): boolean {
    return this.ready;
  }

  whenReady(): Promise<void> {
    return Promise.resolve();
  }

  getName(): string {
    return this.appName;
  }

  setName(name: string): void {
    this.appName = name;
  }

  getVersion(): string {
    return this.appVersion;
  }

  getPath(name: 'home' | 'appData' | 'userData' | 'temp' | 'desktop' | 'documents'): string {
    const home = homedir();
    switch (name) {
      case 'home':
        return home;
      case 'temp':
        return tmpdir();
      case 'desktop':
        return join(home, 'Desktop');
      case 'documents':
        return join(home, 'Documents');
      case 'appData':
        return process.env.APPDATA || join(home, '.config');
      case 'userData':
        return join(process.env.APPDATA || join(home, '.config'), this.appName);
      default:
        return home;
    }
  }

  quit(): void {
    for (const win of [...BrowserWindow.getAllWindows()]) {
      win.close();
    }
    this.emit('before-quit');
    this.emit('will-quit');
    this.emit('quit');
  }
}

export const app = new AppImpl();

// ---------------------------------------------------------------------------
// shell
// ---------------------------------------------------------------------------

export const shell = {
  async openExternal(url: string): Promise<void> {
    if (process.platform === 'win32') {
      spawn('cmd.exe', ['/c', 'start', '', url], { detached: true, shell: false, stdio: 'ignore' }).unref();
    } else if (process.platform === 'darwin') {
      spawn('open', [url], { detached: true, shell: false, stdio: 'ignore' }).unref();
    } else {
      spawn('xdg-open', [url], { detached: true, shell: false, stdio: 'ignore' }).unref();
    }
  },
};

// ---------------------------------------------------------------------------
// Renderer bootstrap script (injected via CDP Page.addScriptToEvaluateOnNewDocument)
// ---------------------------------------------------------------------------

function buildRendererBootstrap(preloadSource: string): string {
  return `
(() => {
  if (window.__b8gElectronBootstrapped) return;
  window.__b8gElectronBootstrapped = true;

  let nextInvokeId = 1;
  const pendingInvokes = new Map();
  const listeners = new Map();

  window.__b8gElectronResolve = (id, ok, payload) => {
    const p = pendingInvokes.get(id);
    if (!p) return;
    pendingInvokes.delete(id);
    if (ok) p.resolve(payload);
    else p.reject(new Error(String(payload)));
  };

  window.__b8gElectronEmit = (channel, args) => {
    const set = listeners.get(channel);
    if (!set) return;
    const evt = { sender: ipcRenderer };
    for (const fn of [...set]) {
      try { fn(evt, ...(Array.isArray(args) ? args : [])); } catch (e) { console.error(e); }
    }
  };

  const ipcRenderer = {
    invoke(channel, ...args) {
      const id = nextInvokeId++;
      return new Promise((resolve, reject) => {
        pendingInvokes.set(id, { resolve, reject });
        window.__b8gElectronSend(JSON.stringify({ type: 'invoke', id, channel, args }));
      });
    },
    send(channel, ...args) {
      window.__b8gElectronSend(JSON.stringify({ type: 'send', channel, args }));
    },
    on(channel, fn) {
      if (!listeners.has(channel)) listeners.set(channel, new Set());
      listeners.get(channel).add(fn);
      return ipcRenderer;
    },
    once(channel, fn) {
      const wrapper = (evt, ...args) => {
        ipcRenderer.removeListener(channel, wrapper);
        fn(evt, ...args);
      };
      return ipcRenderer.on(channel, wrapper);
    },
    removeListener(channel, fn) {
      listeners.get(channel)?.delete(fn);
      return ipcRenderer;
    },
    removeAllListeners(channel) {
      if (channel) listeners.delete(channel);
      else listeners.clear();
      return ipcRenderer;
    },
  };

  const contextBridge = {
    exposeInMainWorld(apiKey, apiObj) {
      Object.defineProperty(window, apiKey, {
        value: apiObj,
        writable: false,
        configurable: false,
        enumerable: true,
      });
    },
  };

  const electronApi = { ipcRenderer, contextBridge };
  const preloadRequire = (id) => {
    if (id === 'electron' || id === 'b8g-electron') return electronApi;
    throw new Error('[b8g-electron preload] Unsupported require: ' + id);
  };

  window.__b8gElectron = electronApi;

  ${
    preloadSource
      ? `(function(require) {\n${preloadSource}\n})(preloadRequire);`
      : ''
  }
})();
`;
}

// ---------------------------------------------------------------------------
// WebContents & BrowserWindow
// ---------------------------------------------------------------------------

export interface BrowserWindowOptions {
  width?: number;
  height?: number;
  title?: string;
  show?: boolean;
  headless?: boolean;
  chromePath?: string;
  strictContext?: boolean;
  callerContext?: ExecutionContext;
  webPreferences?: {
    preload?: string;
    contextIsolation?: boolean;
    nodeIntegration?: boolean;
  };
}

interface PendingRpc {
  resolve: (val: any) => void;
  reject: (err: Error) => void;
}

export class WebContents extends EventEmitter {
  private win: BrowserWindow;
  constructor(win: BrowserWindow) {
    super();
    this.win = win;
  }

  send(channel: string, ...args: unknown[]): void {
    const js = `window.__b8gElectronEmit && window.__b8gElectronEmit(${JSON.stringify(channel)}, ${JSON.stringify(args)})`;
    void this.win._cdpSend('Runtime.evaluate', { expression: js }).catch(() => {});
  }

  async executeJavaScript<T = any>(code: string): Promise<T> {
    const res = await this.win._cdpSend<{
      result?: { value?: T };
      exceptionDetails?: { text?: string; exception?: { description?: string } };
    }>('Runtime.evaluate', {
      expression: code,
      awaitPromise: true,
      returnByValue: true,
    });
    if (res?.exceptionDetails) {
      throw new Error(
        res.exceptionDetails.exception?.description || res.exceptionDetails.text || 'JS evaluation error',
      );
    }
    return res?.result?.value as T;
  }
}

export class BrowserWindow extends EventEmitter {
  private static windows = new Set<BrowserWindow>();

  readonly webContents: WebContents;
  readonly chromePath: string;
  private opts: Required<Pick<BrowserWindowOptions, 'width' | 'height' | 'title' | 'show'>> & {
    headless: boolean;
    preloadPath?: string;
  };
  private proc: ChildProcess | null = null;
  private userDataDir: string | null = null;
  private cdpPipe: CdpPipeTransport | null = null;
  private cdpSessionId: string | undefined = undefined;
  private loadResolvers: Array<() => void> = [];
  private readyPromise: Promise<void> | null = null;
  private destroyed = false;

  constructor(options: BrowserWindowOptions = {}) {
    super();
    this.chromePath = options.chromePath || resolveSharedChromeBinary();
    const forceHeadless = process.env.B8G_ELECTRON_HEADLESS === '1';
    const headless = options.headless ?? (options.show === false || forceHeadless);

    if (options.show !== false && !headless) {
      checkElectronWindowAdmissibility(options.callerContext, {
        strict: options.strictContext,
      });
    }

    this.opts = {
      width: options.width ?? 1024,
      height: options.height ?? 680,
      title: options.title ?? 'B8G-Electron',
      show: options.show ?? true,
      headless,
      preloadPath: options.webPreferences?.preload,
    };

    this.webContents = new WebContents(this);
    BrowserWindow.windows.add(this);
  }

  static getAllWindows(): BrowserWindow[] {
    return [...BrowserWindow.windows];
  }

  isDestroyed(): boolean {
    return this.destroyed;
  }

  private async ensureLaunched(initialUrl: string): Promise<void> {
    if (this.readyPromise) return this.readyPromise;
    this.readyPromise = this._launch(initialUrl);
    return this.readyPromise;
  }

  private async _launch(initialUrl: string): Promise<void> {
    const userDataDir = mkdtempSync(join(tmpdir(), 'b8g-electron-'));
    this.userDataDir = userDataDir;

    const args = [
      '--remote-debugging-pipe',
      `--user-data-dir=${userDataDir}`,
      `--window-size=${this.opts.width},${this.opts.height}`,
      '--no-first-run',
      '--no-default-browser-check',
      '--disable-sync',
      '--disable-background-networking',
      '--disable-component-update',
      '--simulate-outdated-no-au=Tue, 31 Dec 2099 23:59:59 GMT',
    ];

    if (this.opts.headless) {
      args.push('--headless=new', '--no-sandbox', '--disable-gpu', 'about:blank');
    } else {
      // Native app window mode (no browser chrome/tabs — pure desktop app window!)
      args.push('--window-position=80,60', `--app=about:blank`);
    }

    const proc = spawn(this.chromePath, args, {
      stdio: ['pipe', 'pipe', 'pipe', 'pipe', 'pipe'],
      shell: false,
      windowsHide: this.opts.headless,
      env: buildSanitizedPowerOnEnv(process.env),
    });
    this.proc = proc;
    proc.stdout?.resume();
    proc.stderr?.resume();

    proc.once('exit', () => {
      if (!this.destroyed) {
        this._markDestroyed();
      }
    });

    const writeStream = proc.stdio[3] as Writable | undefined;
    const readStream = proc.stdio[4] as Readable | undefined;
    if (!writeStream || !readStream) {
      this.close();
      throw new Error('[b8g-electron] Failed to open CDP --remote-debugging-pipe streams stdio[3]/stdio[4]');
    }

    const pipe = new CdpPipeTransport({
      writeStream,
      readStream,
      defaultTimeoutMs: 20_000,
    });
    this.cdpPipe = pipe;

    pipe.onClose(() => {
      if (!this.destroyed) {
        this._markDestroyed();
      }
    });

    let targetId = '';
    const deadline = Date.now() + 20_000;
    while (Date.now() < deadline && !targetId) {
      if (proc.exitCode !== null) {
        throw new Error(`[b8g-electron] Shared Chromium exited early (code=${proc.exitCode})`);
      }
      try {
        const res = await pipe.sendCommand<{
          targetInfos?: Array<{ targetId?: string; type?: string }>;
        }>('Target.getTargets');
        const page = (res.targetInfos ?? []).find((t) => t.type === 'page' && t.targetId);
        if (page?.targetId) {
          targetId = page.targetId;
          break;
        }
      } catch {
        // waiting for DevTools pipe readiness
      }
      await new Promise((r) => setTimeout(r, 80));
    }

    if (!targetId) {
      try {
        const created = await pipe.sendCommand<{ targetId?: string }>('Target.createTarget', {
          url: 'about:blank',
        });
        targetId = created.targetId ?? '';
      } catch {
        // handled below
      }
    }

    if (!targetId) {
      this.close();
      throw new Error('[b8g-electron] Timed out connecting to shared Chromium over --remote-debugging-pipe');
    }

    const attached = await pipe.sendCommand<{ sessionId: string }>('Target.attachToTarget', {
      targetId,
      flatten: true,
    });
    this.cdpSessionId = attached.sessionId;

    pipe.onEvent((evt) => {
      if (evt.sessionId && evt.sessionId !== this.cdpSessionId) return;
      // Live renderer -> main IPC binding callback
      if (evt.method === 'Runtime.bindingCalled' && evt.params?.name === '__b8gElectronSend') {
        void this._handleBindingMessage(String(evt.params.payload || ''));
      } else if (evt.method === 'Page.loadEventFired') {
        const waiters = this.loadResolvers.splice(0);
        for (const fn of waiters) fn();
      }
    });

    await this._cdpSend('Page.enable');
    await this._cdpSend('Runtime.enable');
    await this._cdpSend('Runtime.addBinding', { name: '__b8gElectronSend' });

    const preloadSource = this.opts.preloadPath ? readFileSync(this.opts.preloadPath, 'utf8') : '';
    const bootstrap = buildRendererBootstrap(preloadSource);
    await this._cdpSend('Page.addScriptToEvaluateOnNewDocument', { source: bootstrap });

    if (initialUrl && initialUrl !== 'about:blank') {
      await this._navigateAndWait(initialUrl);
      if (!this.opts.headless) {
        await this._cdpSend('Page.bringToFront');
      }
    }
  }

  private async _handleBindingMessage(raw: string): Promise<void> {
    let parsed: { type: string; id?: number; channel: string; args?: unknown[] };
    try {
      parsed = JSON.parse(raw);
    } catch {
      return;
    }

    const args = Array.isArray(parsed.args) ? parsed.args : [];
    if (parsed.type === 'send') {
      ipcMain._dispatchSend(this.webContents, parsed.channel, args);
    } else if (parsed.type === 'invoke' && typeof parsed.id === 'number') {
      try {
        const result = await ipcMain._dispatchInvoke(this.webContents, parsed.channel, args);
        const js = `window.__b8gElectronResolve(${parsed.id}, true, ${JSON.stringify(result === undefined ? null : result)})`;
        await this._cdpSend('Runtime.evaluate', { expression: js });
      } catch (err: any) {
        const errMsg = err?.message || String(err);
        const js = `window.__b8gElectronResolve(${parsed.id}, false, ${JSON.stringify(errMsg)})`;
        await this._cdpSend('Runtime.evaluate', { expression: js }).catch(() => {});
      }
    }
  }

  private async _navigateAndWait(url: string): Promise<void> {
    const loadPromise = new Promise<void>((resolveLoad) => {
      const timer = setTimeout(() => resolveLoad(), 10_000);
      this.loadResolvers.push(() => {
        clearTimeout(timer);
        resolveLoad();
      });
    });
    await this._cdpSend('Page.navigate', { url });
    await loadPromise;
    this.webContents.emit('did-finish-load');
    this.emit('ready-to-show');
  }

  _cdpSend<T = any>(method: string, params: Record<string, unknown> = {}): Promise<T> {
    if (this.destroyed || !this.cdpPipe) {
      return Promise.reject(new Error('BrowserWindow is destroyed'));
    }
    return this.cdpPipe.sendCommand(method, params, this.cdpSessionId) as Promise<T>;
  }

  async loadURL(url: string): Promise<void> {
    if (!this.readyPromise) {
      await this.ensureLaunched(url);
    } else {
      await this.readyPromise;
      await this._navigateAndWait(url);
    }
  }

  async loadFile(filePath: string): Promise<void> {
    const abs = resolve(filePath);
    if (!existsSync(abs)) {
      throw new Error(`[b8g-electron] File not found: ${abs}`);
    }
    await this.loadURL(pathToFileURL(abs).href);
  }

  async setTitle(title: string): Promise<void> {
    this.opts.title = title;
    if (this.cdpPipe && !this.destroyed) {
      await this._cdpSend('Runtime.evaluate', {
        expression: `document.title = ${JSON.stringify(title)}`,
      }).catch(() => {});
    }
  }

  close(): void {
    if (this.destroyed) return;
    this._markDestroyed();
    try {
      this.cdpPipe?.close();
    } catch {
      // ignore
    }
    try {
      this.proc?.kill();
    } catch {
      // ignore
    }
    const dir = this.userDataDir;
    this.userDataDir = null;
    if (dir) {
      setTimeout(() => {
        try {
          rmSync(dir, { recursive: true, force: true });
        } catch {
          // ignore locked temp files on Windows
        }
      }, 200).unref();
    }
  }

  private _markDestroyed(): void {
    if (this.destroyed) return;
    this.destroyed = true;
    BrowserWindow.windows.delete(this);
    this.emit('closed');
    if (BrowserWindow.windows.size === 0) {
      app.emit('window-all-closed');
    }
  }
}

export {
  extractAsarToDir,
  inspectAsarArchive,
  packAsarArchive,
  readAsarFile,
  readAsarHeader,
  scanInstalledElectronApps,
  type AsarFileEntry,
  type AsarFileNode,
  type AsarHeader,
  type AsarInspection,
  type InstalledElectronAppReport,
} from './asar-reader.mts';
export {
  Menu,
  MenuItem,
  screen,
  net,
  powerMonitor,
  systemPreferences,
  nativeTheme,
  session,
  SessionImpl,
  MessagePortMain,
  MessageChannelMain,
  clipboard,
  nativeImage,
  NativeImage,
  dialog,
  type MenuItemConstructorOptions,
  type DisplayInfo,
  type DisplayRect,
} from './vscode-desktop-shims.mts';
