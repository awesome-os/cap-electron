/**
 * @file intersections/b8g-electron/asar-reader.mts
 * @description Zero-dependency Electron ASAR (Chromium Pickle) reader, inspector,
 * zero-mutation temp extractor, spec-compliant packer, and installed-app scanner.
 *
 * Allows `b8g-electron --asar <path/to/app.asar>` to inspect or launch already-installed
 * Electron apps without mutating their signed Program Files directories.
 *
 * Strictly `erasableSyntaxOnly: true` & zero external dependencies.
 */
import {
  closeSync,
  copyFileSync,
  existsSync,
  mkdirSync,
  openSync,
  readdirSync,
  readFileSync,
  readSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import process from 'node:process';

export interface AsarFileNode {
  readonly size?: number;
  readonly offset?: string;
  readonly unpacked?: boolean;
  readonly executable?: boolean;
  readonly files?: Readonly<Record<string, AsarFileNode>>;
}

export interface AsarHeader {
  readonly files: Readonly<Record<string, AsarFileNode>>;
}

export interface AsarFileEntry {
  readonly path: string;
  readonly size: number;
  readonly offset: number;
  readonly unpacked: boolean;
}

export interface AsarInspection {
  readonly asarPath: string;
  readonly asarBytes: number;
  readonly headerBytes: number;
  readonly dataOffset: number;
  readonly totalFiles: number;
  readonly unpackedFiles: number;
  readonly nativeAddons: readonly string[];
  readonly packageName: string | null;
  readonly packageVersion: string | null;
  readonly mainEntry: string | null;
  readonly hasUnpackedDir: boolean;
  readonly entries: readonly AsarFileEntry[];
}

export interface InstalledElectronAppReport {
  readonly appDir: string;
  readonly asarPath: string;
  readonly packageName: string | null;
  readonly packageVersion: string | null;
  readonly mainEntry: string | null;
  readonly hostExePath: string | null;
  readonly hostExeBytes: number;
  readonly asarBytes: number;
  readonly nativeAddonCount: number;
}

function align4(n: number): number {
  return (n + 3) & ~3;
}

/**
 * Reads only the Chromium Pickle header from an `.asar` file (O(header) — does NOT
 * load the entire archive payload into memory).
 */
export function readAsarHeader(asarPath: string): {
  readonly header: AsarHeader;
  readonly headerBytes: number;
  readonly dataOffset: number;
  readonly asarBytes: number;
} {
  const absPath = resolve(asarPath);
  const st = statSync(absPath);
  if (st.size < 16) {
    throw new Error(`[b8g-electron/asar] File too small to be a valid ASAR archive: ${absPath}`);
  }

  const fd = openSync(absPath, 'r');
  try {
    const prefix = Buffer.alloc(16);
    const bytesRead = readSync(fd, prefix, 0, 16, 0);
    if (bytesRead < 16) {
      throw new Error(`[b8g-electron/asar] Truncated ASAR pickle prefix: ${absPath}`);
    }

    const sizePicklePayload = prefix.readUInt32LE(0);
    const headerBufSize = prefix.readUInt32LE(4);
    const headerPicklePayloadSize = prefix.readUInt32LE(8);
    const headerStrLen = prefix.readUInt32LE(12);

    if (sizePicklePayload !== 4 || headerBufSize < 8 || headerStrLen > headerPicklePayloadSize) {
      throw new Error(
        `[b8g-electron/asar] Invalid Chromium Pickle header in ${absPath} (sizePayload=${sizePicklePayload}, headerBuf=${headerBufSize}, strLen=${headerStrLen})`,
      );
    }

    const dataOffset = 8 + headerBufSize;
    if (dataOffset > st.size) {
      throw new Error(`[b8g-electron/asar] ASAR header exceeds file size (${dataOffset} > ${st.size})`);
    }

    const jsonBuf = Buffer.alloc(headerStrLen);
    const readJson = readSync(fd, jsonBuf, 0, headerStrLen, 16);
    if (readJson < headerStrLen) {
      throw new Error(`[b8g-electron/asar] Truncated ASAR JSON header in ${absPath}`);
    }

    const parsed = JSON.parse(jsonBuf.toString('utf8')) as AsarHeader;
    if (!parsed || typeof parsed !== 'object' || !parsed.files) {
      throw new Error(`[b8g-electron/asar] Malformed ASAR header JSON in ${absPath}`);
    }

    return {
      header: parsed,
      headerBytes: headerStrLen,
      dataOffset,
      asarBytes: st.size,
    };
  } finally {
    closeSync(fd);
  }
}

function flattenEntries(
  node: AsarFileNode,
  prefix: string,
  out: AsarFileEntry[],
): void {
  if (!node.files) return;
  for (const [name, child] of Object.entries(node.files)) {
    const relPath = prefix ? `${prefix}/${name}` : name;
    if (child.files) {
      flattenEntries(child, relPath, out);
    } else {
      out.push({
        path: relPath,
        size: child.size ?? 0,
        offset: child.offset !== undefined ? Number(child.offset) : 0,
        unpacked: child.unpacked === true,
      });
    }
  }
}

/**
 * Reads a single file directly out of an `.asar` archive (or its `.unpacked` sibling)
 * without extracting the archive.
 */
export function readAsarFile(asarPath: string, archiveRelPath: string): Buffer {
  const absPath = resolve(asarPath);
  const normalized = archiveRelPath.replace(/\\/g, '/').replace(/^\/+/, '');
  const { header, dataOffset } = readAsarHeader(absPath);

  const parts = normalized.split('/').filter(Boolean);
  let cur: AsarFileNode | undefined = { files: header.files };
  for (const part of parts) {
    cur = cur?.files?.[part];
    if (!cur) {
      throw new Error(`[b8g-electron/asar] Entry not found in ${absPath}: ${normalized}`);
    }
  }
  if (cur.files) {
    throw new Error(`[b8g-electron/asar] Path is a directory, not a file: ${normalized}`);
  }

  if (cur.unpacked) {
    const unpackedFile = join(`${absPath}.unpacked`, ...parts);
    return readFileSync(unpackedFile);
  }

  const size = cur.size ?? 0;
  const offset = cur.offset !== undefined ? Number(cur.offset) : 0;
  const buf = Buffer.alloc(size);
  if (size === 0) return buf;

  const fd = openSync(absPath, 'r');
  try {
    readSync(fd, buf, 0, size, dataOffset + offset);
  } finally {
    closeSync(fd);
  }
  return buf;
}

/**
 * Inspects an `.asar` archive's metadata, package.json main entry, and native `.node` addons.
 */
export function inspectAsarArchive(asarPath: string): AsarInspection {
  const absPath = resolve(asarPath);
  const { header, headerBytes, dataOffset, asarBytes } = readAsarHeader(absPath);
  const entries: AsarFileEntry[] = [];
  flattenEntries({ files: header.files }, '', entries);

  const nativeAddons: string[] = [];
  let unpackedFiles = 0;
  let hasPackageJson = false;

  for (const entry of entries) {
    if (entry.unpacked) unpackedFiles += 1;
    if (entry.path.endsWith('.node')) nativeAddons.push(entry.path);
    if (entry.path === 'package.json') hasPackageJson = true;
  }

  let packageName: string | null = null;
  let packageVersion: string | null = null;
  let mainEntry: string | null = null;

  if (hasPackageJson) {
    try {
      const pkg = JSON.parse(readAsarFile(absPath, 'package.json').toString('utf8')) as {
        name?: string;
        version?: string;
        main?: string;
      };
      packageName = typeof pkg.name === 'string' ? pkg.name : null;
      packageVersion = typeof pkg.version === 'string' ? pkg.version : null;
      mainEntry = typeof pkg.main === 'string' ? pkg.main : null;
    } catch {
      // Malformed package.json inside third-party asar — keep null metadata
    }
  }

  return {
    asarPath: absPath,
    asarBytes,
    headerBytes,
    dataOffset,
    totalFiles: entries.length,
    unpackedFiles,
    nativeAddons,
    packageName,
    packageVersion,
    mainEntry,
    hasUnpackedDir: existsSync(`${absPath}.unpacked`),
    entries,
  };
}

/**
 * Extracts an `.asar` archive into a clean staging directory (zero mutation of the
 * original installed app folder) and returns the resolved main entrypoint path if present.
 */
export function extractAsarToDir(
  asarPath: string,
  targetDir: string,
): { readonly targetDir: string; readonly extractedFiles: number; readonly mainFile: string | null } {
  const absAsar = resolve(asarPath);
  const absOut = resolve(targetDir);
  const inspection = inspectAsarArchive(absAsar);
  mkdirSync(absOut, { recursive: true });

  const fd = openSync(absAsar, 'r');
  try {
    for (const entry of inspection.entries) {
      const dest = join(absOut, ...entry.path.split('/'));
      mkdirSync(dirname(dest), { recursive: true });
      if (entry.unpacked) {
        const srcUnpacked = join(`${absAsar}.unpacked`, ...entry.path.split('/'));
        if (existsSync(srcUnpacked)) {
          copyFileSync(srcUnpacked, dest);
        }
        continue;
      }
      const buf = Buffer.alloc(entry.size);
      if (entry.size > 0) {
        readSync(fd, buf, 0, entry.size, inspection.dataOffset + entry.offset);
      }
      writeFileSync(dest, buf);
    }
  } finally {
    closeSync(fd);
  }

  let mainFile: string | null = null;
  if (inspection.mainEntry) {
    const candidate = resolve(absOut, inspection.mainEntry);
    if (existsSync(candidate)) mainFile = candidate;
  } else if (existsSync(join(absOut, 'index.js'))) {
    mainFile = join(absOut, 'index.js');
  }

  return {
    targetDir: absOut,
    extractedFiles: inspection.entries.length,
    mainFile,
  };
}

/**
 * Packs an in-memory map of relative paths -> Buffers/strings into a spec-compliant
 * Chromium Pickle `.asar` archive (used for testing & zero-dependency packaging).
 */
export function packAsarArchive(
  files: Readonly<Record<string, Buffer | string>>,
  outPath: string,
): string {
  const root: { files: Record<string, any> } = { files: {} };
  const chunks: Buffer[] = [];
  let runningOffset = 0;

  for (const [rawPath, content] of Object.entries(files).sort(([a], [b]) => a.localeCompare(b))) {
    const norm = rawPath.replace(/\\/g, '/').replace(/^\/+/, '');
    const parts = norm.split('/').filter(Boolean);
    if (parts.length === 0) continue;

    let cur = root;
    for (let i = 0; i < parts.length - 1; i += 1) {
      const seg = parts[i]!;
      if (!cur.files[seg]) cur.files[seg] = { files: {} };
      cur = cur.files[seg];
    }
    const buf = typeof content === 'string' ? Buffer.from(content, 'utf8') : content;
    cur.files[parts[parts.length - 1]!] = {
      size: buf.length,
      offset: String(runningOffset),
    };
    chunks.push(buf);
    runningOffset += buf.length;
  }

  const headerJson = Buffer.from(JSON.stringify(root), 'utf8');
  const paddedStrLen = align4(headerJson.length);
  const headerPicklePayloadSize = 4 + paddedStrLen;
  const headerBufSize = 4 + headerPicklePayloadSize;

  const headerBuf = Buffer.alloc(8 + headerBufSize, 0);
  headerBuf.writeUInt32LE(4, 0);
  headerBuf.writeUInt32LE(headerBufSize, 4);
  headerBuf.writeUInt32LE(headerPicklePayloadSize, 8);
  headerBuf.writeUInt32LE(headerJson.length, 12);
  headerJson.copy(headerBuf, 16);

  const absOut = resolve(outPath);
  mkdirSync(dirname(absOut), { recursive: true });
  writeFileSync(absOut, Buffer.concat([headerBuf, ...chunks]));
  return absOut;
}

/**
 * Bounded, depth-limited scan of common local install roots for already-installed
 * Electron apps (`resources/app.asar`) and their duplicated ~180 MB host executables.
 */
export function scanInstalledElectronApps(
  searchRoots?: readonly string[],
  maxDepth: number = 3,
): readonly InstalledElectronAppReport[] {
  const defaultRoots =
    process.platform === 'win32'
      ? [
          process.env.LOCALAPPDATA ? join(process.env.LOCALAPPDATA, 'Programs') : '',
          process.env.LOCALAPPDATA ?? '',
          'C:\\Program Files',
        ].filter(Boolean)
      : ['/opt', '/usr/lib', '/usr/share'];

  const roots = searchRoots && searchRoots.length > 0 ? searchRoots : defaultRoots;
  const found: InstalledElectronAppReport[] = [];
  const seenAsars = new Set<string>();

  const walk = (dir: string, depth: number): void => {
    if (depth > maxDepth || !existsSync(dir)) return;
    let entries;
    try {
      entries = readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }

    const asarCandidate = join(dir, 'resources', 'app.asar');
    if (existsSync(asarCandidate) && !seenAsars.has(asarCandidate)) {
      seenAsars.add(asarCandidate);
      try {
        const info = inspectAsarArchive(asarCandidate);
        let hostExePath: string | null = null;
        let hostExeBytes = 0;
        for (const e of entries) {
          if (e.isFile() && e.name.toLowerCase().endsWith('.exe')) {
            const p = join(dir, e.name);
            const sz = statSync(p).size;
            if (sz > hostExeBytes) {
              hostExeBytes = sz;
              hostExePath = p;
            }
          }
        }
        found.push({
          appDir: dir,
          asarPath: asarCandidate,
          packageName: info.packageName,
          packageVersion: info.packageVersion,
          mainEntry: info.mainEntry,
          hostExePath,
          hostExeBytes,
          asarBytes: info.asarBytes,
          nativeAddonCount: info.nativeAddons.length,
        });
      } catch {
        // Skip unreadable or non-standard asar
      }
      return;
    }

    for (const e of entries) {
      if (!e.isDirectory()) continue;
      if (e.name.startsWith('.') || e.name === 'node_modules' || e.name === 'Windows') continue;
      walk(join(dir, e.name), depth + 1);
    }
  };

  for (const r of roots) {
    walk(r, 0);
  }
  return found;
}
