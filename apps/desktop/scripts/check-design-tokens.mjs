#!/usr/bin/env node
// Design-token guard: keeps new styling debt out of the codebase.
//
// 1. Raw hex colors may only live in the token source files
//    (tokens.css, palettes.css, modern-colors.css) and in <style> blocks that
//    belong to brand assets. Everything else must use CSS variables.
// 2. Tailwind palette utilities (text-emerald-600, bg-rose-500, ...) must use
//    the semantic aliases instead (text-success, text-destructive, ...).
// 3. var(--x) references must resolve to a custom property defined in the
//    style sheets (catches typos like the historical var(--color-green-600)).

import { readdir, readFile, stat } from "node:fs/promises";
import { join } from "node:path";

const APP = "src";
const TOKEN_SOURCE_FILES = new Set(["src/styles/tokens.css", "src/styles/palettes.css", "src/styles/modern-colors.css"]);
const HEX_ALLOWED_IN_STYLE = new Set(["src/components/brand/brand.css"]);
// Runtime-managed namespaces that are not declared in the style sheets.
const EXTERNAL_VAR_PREFIXES = ["--reka-", "--tw-"];

const hexPattern = /#[0-9a-fA-F]{3,8}(?![0-9a-zA-Z])/g;
const paletteUtilityPattern = /\b(?:text|bg|border|ring|fill|stroke)-(?:amber|blue|cyan|emerald|fuchsia|green|indigo|lime|orange|pink|purple|red|rose|sky|slate|teal|violet|yellow|zinc|neutral|stone|gray)-\d{2,3}\b/g;
const varReferencePattern = /var\(\s*(--[\w-]+)/g;

async function walk(dir) {
  const entries = await readdir(dir, { withFileTypes: true });
  const files = [];
  for (const entry of entries) {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) files.push(...(await walk(path)));
    else if (/\.(vue|ts|tsx|css)$/.test(entry.name)) files.push(path);
  }
  return files;
}

async function main() {
  const files = (await walk(APP)).concat(await walk("scripts")).filter((file) => !file.startsWith("scripts/"));
  const violations = [];
  const definedVars = new Set();
  const vueStyleBlocks = new Map();

  for (const file of files) {
    const source = await readFile(file, "utf8");
    if (file.endsWith(".css")) {
      if (!TOKEN_SOURCE_FILES.has(file)) {
        if (HEX_ALLOWED_IN_STYLE.has(file)) continue;
        for (const match of source.matchAll(hexPattern)) violations.push(`${file}: raw hex color ${match[0]} — use a design token`);
      }
      for (const match of source.matchAll(/(--[\w-]+)\s*:/g)) definedVars.add(match[1]);
    }
    if (file.endsWith(".vue")) {
      for (const block of source.matchAll(/<style[^>]*>([\s\S]*?)<\/style>/g)) {
        const styles = block[1];
        vueStyleBlocks.set(file, (vueStyleBlocks.get(file) ?? "") + styles);
        for (const match of styles.matchAll(/(--[\w-]+)\s*:/g)) definedVars.add(match[1]);
        if (HEX_ALLOWED_IN_STYLE.has(file)) continue;
        for (const match of styles.matchAll(hexPattern)) violations.push(`${file}: raw hex color ${match[0]} in <style> — use a design token`);
      }
      const template = source.match(/<template>([\s\S]*?)<\/template>/)?.[1] ?? "";
      for (const match of template.matchAll(hexPattern)) violations.push(`${file}: raw hex color ${match[0]} in template — use a design token`);
    }
    for (const match of source.matchAll(paletteUtilityPattern)) {
      violations.push(`${file}: palette utility ${match[0]} — use the semantic token class`);
    }
  }

  for (const file of files) {
    if (file.endsWith(".css")) continue;
    const source = await readFile(file, "utf8");
    const searchable = file.endsWith(".vue") ? source.replace(/<style[^>]*>[\s\S]*?<\/style>/g, "") : source;
    for (const match of searchable.matchAll(varReferencePattern)) {
      const name = match[1];
      if (EXTERNAL_VAR_PREFIXES.some((prefix) => name.startsWith(prefix))) continue;
      if (!definedVars.has(name)) violations.push(`${file}: var(${name}) is not defined in any style sheet`);
    }
  }

  if (violations.length) {
    console.error(`Design token violations (${violations.length}):`);
    for (const violation of violations) console.error(`  ${violation}`);
    process.exit(1);
  }
  console.log(`Design token guard passed (${files.length} files scanned, ${definedVars.size} custom properties defined).`);
}

main().catch((cause) => {
  console.error(cause);
  process.exit(1);
});
