/*
 * Loaded with `node --import` before the real CLI: the portable OBS takes this
 * host for Windows x64, the only one it supports. Nothing else about the
 * process changes. The tests put a script in place of obs64.exe.
 */
import { registerHooks } from "node:module";

const REAL_HOST = "platform = process.platform, arch = process.arch";

registerHooks({
  load(url, context, nextLoad) {
    const loaded = nextLoad(url, context);
    if (!url.endsWith("/packages/obs/dist/portable-install.js")) {
      return loaded;
    }
    const source = String(loaded.source);
    if (!source.includes(REAL_HOST)) {
      throw new Error("the portable OBS no longer reads its host here; update windows-host.mjs");
    }
    return { ...loaded, source: source.replace(REAL_HOST, 'platform = "win32", arch = "x64"') };
  },
});
