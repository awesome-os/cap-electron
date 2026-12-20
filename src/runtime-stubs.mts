/**
 * @file src/runtime-stubs.mts
 * @description Clean, zero-dependency local types and lightweight runtime
 * implementations replacing monorepo-relative imports from `b8g-electron`
 * (`context-algebra`, `sectium-device`, `b8g-devops`, `b8g-host-env`).
 *
 * Strictly `erasableSyntaxOnly: true` & zero external dependencies.
 */
import type { Readable, Writable } from 'node:stream';

// ---------------------------------------------------------------------------
// Execution Context & Admissibility (replaces context-algebra)
// ---------------------------------------------------------------------------

export interface ExecutionCapability {
  readonly tenantId: string;
  readonly scopes: readonly string[];
  readonly epoch: number;
  readonly privateData: boolean;
}

export interface ExecutionContext {
  readonly boundary: string;
  readonly display: 'interactive-fg' | 'headless' | 'background';
  readonly lifetime: string;
  readonly transport: string;
  readonly capability: ExecutionCapability;
  readonly locality: string;
}

export interface AdmissibilityViolation {
  readonly invariant: string;
  readonly message: string;
}

export interface AdmissibilityResult {
  readonly admissible: boolean;
  readonly violations: readonly AdmissibilityViolation[];
}

export function detectCurrentCallerContext(): ExecutionContext {
  const headless =
    process.env.B8G_ELECTRON_HEADLESS === '1' ||
    process.env.CI === 'true' ||
    (process.platform !== 'win32' && !process.env.DISPLAY && !process.env.WAYLAND_DISPLAY);
  return {
    boundary: process.platform === 'win32' ? 'host-win32' : 'host-posix',
    display: headless ? 'headless' : 'interactive-fg',
    lifetime: 'process-bound',
    transport: 'cdp-pipe',
    capability: {
      tenantId: 'local-user',
      scopes: ['electron:window'],
      epoch: 1,
      privateData: true,
    },
    locality: 'local-arena',
  };
}

export function checkAdmissibility(
  target: ExecutionContext,
  caller: ExecutionContext,
): AdmissibilityResult {
  const violations: AdmissibilityViolation[] = [];
  if (target.display === 'interactive-fg' && caller.display !== 'interactive-fg') {
    violations.push({
      invariant: 'VISUAL_REACHABILITY',
      message: `Target requires '${target.display}' display, but caller context is '${caller.display}'.`,
    });
  }
  return {
    admissible: violations.length === 0,
    violations,
  };
}

// ---------------------------------------------------------------------------
// DevOps Event Sink (replaces b8g-devops)
// ---------------------------------------------------------------------------

export interface DevOpsEvent {
  readonly severity: string;
  readonly domain: string;
  readonly source: string;
  readonly code: string;
  readonly message: string;
  readonly minPersona?: string;
  readonly emitConsole?: boolean;
}

export function emitDevOpsEvent(event: DevOpsEvent, _callerCtx?: ExecutionContext): boolean {
  if (event.emitConsole) {
    console.warn(`[${event.source}] ${event.code}: ${event.message}`);
  }
  return true;
}

// ---------------------------------------------------------------------------
// Sectium Device IPC Protocol (replaces sectium-device/*)
// ---------------------------------------------------------------------------

export class SectiumDeviceOfflineError extends Error {
  readonly code = 'DEVICE_OFFLINE';
  constructor(message = 'Sectium device pipe is offline') {
    super(message);
    this.name = 'SectiumDeviceOfflineError';
  }
}

export function getSectiumDevicePipePath(override?: string): string {
  if (override) return override;
  if (process.env.SECTIUM_DEVICE_PIPE) return process.env.SECTIUM_DEVICE_PIPE;
  return process.platform === 'win32'
    ? '\\\\.\\pipe\\awesome-os-sectium-device'
    : '/tmp/awesome-os-sectium-device.sock';
}

export class SectiumDeviceClient {
  readonly pipePath: string;
  readonly timeoutMs: number;

  constructor(opts: { readonly pipePath?: string; readonly timeoutMs?: number } = {}) {
    this.pipePath = getSectiumDevicePipePath(opts.pipePath);
    this.timeoutMs = opts.timeoutMs ?? 500;
  }

  async ping(): Promise<void> {
    throw new SectiumDeviceOfflineError(`No Sectium device daemon listening on ${this.pipePath}`);
  }
}

export function buildSanitizedPowerOnEnv(base: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  const out: NodeJS.ProcessEnv = {};
  for (const [k, v] of Object.entries(base)) {
    if (v === undefined) continue;
    if (k.startsWith('NODE_OPTIONS') || k.startsWith('ELECTRON_RUN_AS_NODE')) continue;
    out[k] = v;
  }
  return out;
}

// ---------------------------------------------------------------------------
// CDP --remote-debugging-pipe NUL-delimited JSON transport
// ---------------------------------------------------------------------------

export interface CdpEvent {
  readonly sessionId?: string;
  readonly method: string;
  readonly params?: Record<string, any>;
}

interface PendingCommand {
  readonly resolve: (val: any) => void;
  readonly reject: (err: Error) => void;
  readonly timer: ReturnType<typeof setTimeout>;
}

export class CdpPipeTransport {
  private readonly writeStream: Writable;
  private readonly readStream: Readable;
  private readonly defaultTimeoutMs: number;
  private nextId = 1;
  private buffer = Buffer.alloc(0);
  private pending = new Map<number, PendingCommand>();
  private eventListeners = new Set<(evt: CdpEvent) => void>();
  private closeListeners = new Set<() => void>();
  private closed = false;

  constructor(opts: {
    readonly writeStream: Writable;
    readonly readStream: Readable;
    readonly defaultTimeoutMs?: number;
  }) {
    this.writeStream = opts.writeStream;
    this.readStream = opts.readStream;
    this.defaultTimeoutMs = opts.defaultTimeoutMs ?? 20_000;

    this.readStream.on('data', (chunk: Buffer) => this.handleChunk(chunk));
    this.readStream.once('close', () => this.close());
    this.readStream.once('end', () => this.close());
    this.readStream.once('error', () => this.close());
  }

  private handleChunk(chunk: Buffer): void {
    this.buffer = this.buffer.length === 0 ? chunk : Buffer.concat([this.buffer, chunk]);
    while (true) {
      const nul = this.buffer.indexOf(0);
      if (nul === -1) break;
      const frame = this.buffer.subarray(0, nul).toString('utf8');
      this.buffer = this.buffer.subarray(nul + 1);
      if (!frame) continue;
      try {
        const msg = JSON.parse(frame) as {
          id?: number;
          result?: any;
          error?: { message?: string };
          method?: string;
          params?: Record<string, any>;
          sessionId?: string;
        };
        if (typeof msg.id === 'number') {
          const p = this.pending.get(msg.id);
          if (p) {
            this.pending.delete(msg.id);
            clearTimeout(p.timer);
            if (msg.error) {
              p.reject(new Error(msg.error.message || 'CDP error'));
            } else {
              p.resolve(msg.result);
            }
          }
        } else if (msg.method) {
          const evt: CdpEvent = {
            sessionId: msg.sessionId,
            method: msg.method,
            params: msg.params,
          };
          for (const fn of this.eventListeners) fn(evt);
        }
      } catch {
        // Ignore malformed frame
      }
    }
  }

  sendCommand<T = any>(
    method: string,
    params: Record<string, unknown> = {},
    sessionId?: string,
  ): Promise<T> {
    if (this.closed) {
      return Promise.reject(new Error('CDP pipe is closed'));
    }
    const id = this.nextId++;
    const payload = sessionId ? { id, method, params, sessionId } : { id, method, params };
    return new Promise<T>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`CDP command timed out: ${method}`));
      }, this.defaultTimeoutMs);
      this.pending.set(id, { resolve, reject, timer });
      try {
        this.writeStream.write(`${JSON.stringify(payload)}\0`);
      } catch (err) {
        this.pending.delete(id);
        clearTimeout(timer);
        reject(err instanceof Error ? err : new Error(String(err)));
      }
    });
  }

  onEvent(listener: (evt: CdpEvent) => void): () => void {
    this.eventListeners.add(listener);
    return () => {
      this.eventListeners.delete(listener);
    };
  }

  onClose(listener: () => void): () => void {
    this.closeListeners.add(listener);
    return () => {
      this.closeListeners.delete(listener);
    };
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    for (const [, p] of this.pending) {
      clearTimeout(p.timer);
      p.reject(new Error('CDP pipe closed'));
    }
    this.pending.clear();
    for (const fn of this.closeListeners) fn();
    this.closeListeners.clear();
  }
}

// ---------------------------------------------------------------------------
// Host Environment Snapshot (replaces sections/b8g-host-env/probe.host.mts)
// ---------------------------------------------------------------------------

export interface HostEnvironmentSnapshot {
  readonly primaryDisplay: {
    readonly width: number;
    readonly height: number;
    readonly scaleFactor: number;
  };
  readonly colorScheme: 'dark' | 'light';
  readonly accentColorHex: string;
  readonly highContrast: boolean;
  readonly reducedMotion: boolean;
}

export function getHostEnvironmentSnapshot(): HostEnvironmentSnapshot {
  return {
    primaryDisplay: { width: 1920, height: 1080, scaleFactor: 1 },
    colorScheme: 'dark',
    accentColorHex: '#38bdf8',
    highContrast: false,
    reducedMotion: false,
  };
}
