# awesome-os/cap-electron

Awesome-OS Electron Compatibility Capability (`io.github.awesome-os.cap-electron`) — zero-copy shared Sectium runtime implementing Electron APIs (`app`, `BrowserWindow`, `ipcMain`, `contextBridge`, ASAR reader, desktop shims, and sovereign `globalThis.ai` bridge).

- **Zero external dependencies** — native Node.js `.mts` (`erasableSyntaxOnly`)
- **Zero-copy shared engine** — launches Electron-API desktop apps on one shared Sectium/Chromium binary via CDP `--remote-debugging-pipe`
- **Spec-compliant ASAR reader/packer** — O(header) Chromium Pickle inspection, direct reads, and zero-mutation extraction
- **SemVer-Triplet Algebra** — deterministic `prebuilt/manifest` built and maintained via `awesome-os/buildchain`
- **License** — Apache-2.0

## Capability Provides

- `electron.resolveBinary` — resolves the shared Sectium/Chromium host binary
- `electron.asar` — header reader, inspector, extractor, packer, and installed-app scanner
- `electron.launch` — creates and loads a `BrowserWindow` on the shared engine
- `electron.version` — returns the capability SemVer-Triplet version

## Capability Requires

- `io.github.awesome-os.cap-chromium-content`

## Commands

```bash
npm run build:prebuilt
npm test
```
