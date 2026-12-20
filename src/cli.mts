#!/usr/bin/env node
/**
 * B8G-Electron CLI Runner (`.\bin\b8g-electron <app-dir|entry.mts|--asar path>`).
 * Launches an Electron-API app (or zero-mutation `.asar` archive) directly on
 * ONE shared sovereign Chromium build.
 */
import { existsSync, mkdtempSync, readFileSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import process from 'node:process';
import { pathToFileURL } from 'node:url';
import {
  extractAsarToDir,
  inspectAsarArchive,
  scanInstalledElectronApps,
} from './asar-reader.mts';

function printUsage(): void {
  console.log(`
B8G-Electron — Zero-Copy Shared-Chromium Electron Shell (0 MB Duplicate Chromium per App)

Usage:
  b8g-electron <app-dir | main.mts> [--headless]
  b8g-electron --asar <path/to/app.asar> [--headless]
  b8g-electron --inspect-asar <path/to/app.asar>
  b8g-electron --scan-installed [root-dir]

Examples:
  b8g-electron intersections/b8g-electron/demo-app
  b8g-electron --inspect-asar "C:\\Users\\...\\resources\\app.asar"
  b8g-electron --asar "C:\\Users\\...\\resources\\app.asar"
  b8g-electron --scan-installed
`.trim());
}

const args = process.argv.slice(2);
if (args.length === 0 || args.includes('-h') || args.includes('--help')) {
  printUsage();
  process.exit(0);
}

let target = '';
let asarTarget = '';
let inspectAsarTarget = '';
let scanInstalled = false;
let scanRoot = '';

for (let i = 0; i < args.length; i += 1) {
  const a = args[i]!;
  if (a === '--headless') {
    process.env.B8G_ELECTRON_HEADLESS = '1';
  } else if (a === '--asar' && args[i + 1]) {
    asarTarget = args[i + 1]!;
    i += 1;
  } else if (a === '--inspect-asar' && args[i + 1]) {
    inspectAsarTarget = args[i + 1]!;
    i += 1;
  } else if (a === '--scan-installed') {
    scanInstalled = true;
    if (args[i + 1] && !args[i + 1]!.startsWith('-')) {
      scanRoot = args[i + 1]!;
      i += 1;
    }
  } else if (!a.startsWith('-') && !target) {
    target = a;
  }
}

if (scanInstalled) {
  const apps = scanInstalledElectronApps(scanRoot ? [scanRoot] : undefined);
  let totalDupBytes = 0;
  console.log(`[b8g-electron] Found ${apps.length} installed Electron app(s):`);
  for (const item of apps) {
    totalDupBytes += item.hostExeBytes;
    const exeMb = (item.hostExeBytes / (1024 * 1024)).toFixed(1);
    const asarMb = (item.asarBytes / (1024 * 1024)).toFixed(1);
    console.log(
      `  - ${item.packageName ?? '(unnamed)'}@${item.packageVersion ?? '?'} | exe=${exeMb} MB | asar=${asarMb} MB | nativeAddons=${item.nativeAddonCount} | ${item.asarPath}`,
    );
  }
  console.log(
    `[b8g-electron] Potential duplicated Chromium host-binary footprint: ${(totalDupBytes / (1024 * 1024)).toFixed(1)} MB`,
  );
  process.exit(0);
}

if (inspectAsarTarget) {
  const info = inspectAsarArchive(inspectAsarTarget);
  console.log(
    JSON.stringify(
      {
        asarPath: info.asarPath,
        packageName: info.packageName,
        packageVersion: info.packageVersion,
        mainEntry: info.mainEntry,
        asarBytes: info.asarBytes,
        headerBytes: info.headerBytes,
        totalFiles: info.totalFiles,
        unpackedFiles: info.unpackedFiles,
        hasUnpackedDir: info.hasUnpackedDir,
        nativeAddons: info.nativeAddons,
      },
      null,
      2,
    ),
  );
  process.exit(0);
}

if (asarTarget) {
  const absAsar = resolve(asarTarget);
  if (!existsSync(absAsar)) {
    console.error(`[b8g-electron] ASAR archive not found: ${absAsar}`);
    process.exit(1);
  }
  const stageDir = mkdtempSync(join(tmpdir(), 'b8g-electron-asar-'));
  const extracted = extractAsarToDir(absAsar, stageDir);
  if (!extracted.mainFile) {
    console.error(`[b8g-electron] No runnable main entry found inside ASAR: ${absAsar}`);
    process.exit(1);
  }
  console.log(
    `[b8g-electron] Staged ${extracted.extractedFiles} file(s) from ${absAsar} -> ${stageDir} (zero mutation of original install)`,
  );
  await import(pathToFileURL(extracted.mainFile).href);
  process.exit(0);
}

if (!target) {
  printUsage();
  process.exit(1);
}

const absTarget = resolve(target);
if (!existsSync(absTarget)) {
  console.error(`[b8g-electron] Entry path not found: ${absTarget}`);
  process.exit(1);
}

let entryFile = absTarget;
if (statSync(absTarget).isDirectory()) {
  const pkgPath = join(absTarget, 'package.json');
  if (existsSync(pkgPath)) {
    const pkg = JSON.parse(readFileSync(pkgPath, 'utf8'));
    entryFile = resolve(absTarget, pkg.main || 'main.mts');
  } else if (existsSync(join(absTarget, 'main.mts'))) {
    entryFile = join(absTarget, 'main.mts');
  } else {
    entryFile = join(absTarget, 'index.mts');
  }
}

if (!existsSync(entryFile)) {
  console.error(`[b8g-electron] Main script not found: ${entryFile}`);
  process.exit(1);
}

await import(pathToFileURL(entryFile).href);
