#!/usr/bin/env node
/**
 * scripts/minify-userscript.mjs — release minification of the Tampermonkey userscript.
 *
 * Reads tampermonkey/volume-control.user.js, minifies it with Terser
 * (compress off, mangle off, comments stripped only), syntax-checks the result
 * with `new Script()`, and writes byte-identical minified copies to:
 *   tampermonkey/volume-control.min.user.js
 *   website/public/tampermonkey/volume-control.min.user.js
 *
 * Usage: node scripts/minify-userscript.mjs [--check]
 */

import { existsSync, readFileSync, writeFileSync, mkdirSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { Script } from "node:vm";
import { minify } from "terser";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const checkOnly = process.argv.includes("--check");
const userscript = join(root, "tampermonkey", "volume-control.user.js");
const outputs = [
    join(root, "tampermonkey", "volume-control.min.user.js"),
    join(root, "website", "public", "tampermonkey", "volume-control.min.user.js"),
];

async function main() {
    const source = readFileSync(userscript, "utf8");

    // The metadata header is a comment block — preserve it verbatim, minify only
    // the body, or Tampermonkey would not recognise the file as a userscript.
    const headerEnd = source.indexOf("// ==/UserScript==");
    if (headerEnd === -1) throw new Error("userscript has no ==/UserScript== header");
    const header = source.slice(0, headerEnd + "// ==/UserScript==".length);
    const body = source.slice(headerEnd + "// ==/UserScript==".length);

    const result = await minify({ "volume-control.user.js": body }, {
        // Keep runtime semantics identical to the source: only strip comments
        // and normalize whitespace (matching scripts/minify.mjs settings).
        compress: false,
        mangle: false,
        format: { comments: false },
    });

    if (result.error) throw result.error;
    if (!result.code) throw new Error("Terser produced no output.");
    if (result.errors && result.errors.length) throw new Error(result.errors.join("; "));

    // Syntax-check the minified output exactly as a userscript manager would load it.
    new Script(result.code, { filename: "volume-control.user.js" });

    const output = header + "\n" + result.code + "\n";
    if (checkOnly) {
        const failures = [];
        for (const out of outputs) {
            if (!existsSync(out)) {
                failures.push(`missing minified artifact: ${out}`);
            } else if (readFileSync(out, "utf8") !== output) {
                failures.push(`stale minified artifact: ${out}`);
            }
        }
        if (failures.length > 0) {
            for (const msg of failures) console.error(`[userscript] ${msg}`);
            console.error("[userscript] run `node scripts/minify-userscript.mjs` to rebuild.");
            process.exit(1);
        }
        console.log(`[userscript] minified check OK (${(output.length / 1024).toFixed(1)} KB)`);
        process.exit(0);
    }
    for (const out of outputs) {
        mkdirSync(dirname(out), { recursive: true });
        writeFileSync(out, output, "utf8");
    }

    console.log(`[userscript] minified ${userscript} -> ${outputs.length} copy/copies`);
    for (const out of outputs) {
        console.log(`[userscript] wrote ${out} (${(output.length / 1024).toFixed(1)} KB)`);
    }
}

main().catch((error) => {
    console.error(error && error.message ? error.message : String(error));
    process.exitCode = 1;
});

