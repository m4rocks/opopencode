import { copyFile, mkdir, rm, writeFile } from "node:fs/promises";
import { build } from "esbuild";

import { core } from "./scripts/core.mjs";

// The server half in one file, so an update is never half old and half new. The language server it starts is a program
// of its own, found beside it.
await rm("dist", { recursive: true, force: true });
await mkdir("dist");
// CI builds the WebAssembly once, as the same file serves every system.
if (process.env.OPOPENCODE_WASM) await copyFile(process.env.OPOPENCODE_WASM, "dist/core.wasm"); else await core();
await build({ entryPoints: ["src/index.ts"], bundle: true, platform: "node", format: "esm", target: "es2023", external: ["bun:sqlite", "@opencode/*"], outfile: "dist/server.js", logLevel: "warning" });
for (const name of ["typescript-language-server.mjs", "typescript-language-server.LICENSE"]) await copyFile(`src/lsp/${name}`, `dist/${name}`);

// Bundles the React page into a string module: the desktop app reads only script files from a plugin's folder.

// What people wrote on GitHub must not reach the network by being shown. Scripts stay out through the sanitizer; the
// policy doesn't name them, as the app adds its side of the bridge with one.
const policy = "img-src 'none'; media-src 'none'; font-src 'none'; frame-src 'none'; object-src 'none'; style-src 'unsafe-inline'; form-action 'none'; base-uri 'none'";
const { outputFiles } = await build({ entryPoints: ["web/github.tsx"], bundle: true, minify: true, write: false, format: "iife", jsx: "automatic", loader: { ".css": "text" }, define: { "process.env.NODE_ENV": '"production"' } });
const script = outputFiles[0].text.replaceAll("</script", "<\\/script");
const page = `<!doctype html><meta charset="utf-8"><meta name="viewport" content="width=device-width"><meta http-equiv="Content-Security-Policy" content="${policy}"><div id="root"></div><script>${script}</script>`;
await writeFile("gui/github.page.js", `module.exports = ${JSON.stringify(page)};\n`);
console.log(`gui/github.page.js ${Math.round(page.length / 1024)} KB`);
