#!/usr/bin/env node
/**
 * Zero-dependency CI static sanity checks for AgentChat:
 * 1. Verifies zero runtime dependencies in package.json
 * 2. Runs `node --check` on all JS/MJS files in bin/, src/, scripts/, test/
 * 3. Runs `bash -n` on all shell scripts
 * 4. Validates JSON syntax in package.json and examples/*.json
 * 5. Validates inline <script> blocks in Web UI HTML files via vm.Script
 * 6. On tag builds, verifies the tag matches the package.json version and has a CHANGELOG.md entry
 */

import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import vm from "node:vm";
import { fileURLToPath } from "node:url";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

function walk(dir, predicate, out = []) {
  if (!fs.existsSync(dir)) return out;
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    if (entry.name === ".git" || entry.name === "node_modules") continue;
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) walk(full, predicate, out);
    else if (predicate(full)) out.push(full);
  }
  return out;
}

// 1. Zero runtime dependencies check
const pkgPath = path.join(ROOT, "package.json");
const pkg = JSON.parse(fs.readFileSync(pkgPath, "utf8"));
for (const field of ["dependencies", "optionalDependencies", "peerDependencies"]) {
  const deps = pkg[field];
  if (deps && Object.keys(deps).length > 0) {
    throw new Error(`Zero-dependency policy violated: package.json "${field}" is non-empty.`);
  }
}
console.log("✔ Zero runtime dependencies verified");

// 2. JS/MJS syntax check
const jsFiles = [
  ...walk(path.join(ROOT, "bin"), (f) => /\.(m?js)$/.test(f)),
  ...walk(path.join(ROOT, "src"), (f) => /\.(m?js)$/.test(f)),
  ...walk(path.join(ROOT, "scripts"), (f) => /\.(m?js)$/.test(f)),
  ...walk(path.join(ROOT, "test"), (f) => /\.(m?js)$/.test(f)),
];
for (const file of jsFiles) {
  execFileSync(process.execPath, ["--check", file], { stdio: "pipe" });
}
console.log(`✔ Syntax-checked ${jsFiles.length} JS/MJS files`);

// 3. Shell script syntax check
const shFiles = [
  ...walk(path.join(ROOT, "scripts"), (f) => f.endsWith(".sh")),
  ...walk(path.join(ROOT, "deploy"), (f) => f.endsWith(".sh")),
];
for (const file of shFiles) {
  execFileSync("bash", ["-n", file], { stdio: "pipe" });
}
console.log(`✔ Syntax-checked ${shFiles.length} shell scripts`);

// 4. JSON files check
const jsonFiles = [
  pkgPath,
  ...walk(path.join(ROOT, "examples"), (f) => f.endsWith(".json")),
];
for (const file of jsonFiles) {
  JSON.parse(fs.readFileSync(file, "utf8"));
}
console.log(`✔ Validated ${jsonFiles.length} JSON files`);

// 5. Web UI inline <script> syntax check
const htmlFiles = walk(path.join(ROOT, "src", "web", "public"), (f) => f.endsWith(".html"));
let scriptCount = 0;
for (const file of htmlFiles) {
  const html = fs.readFileSync(file, "utf8");
  const matches = [...html.matchAll(/<script\b[^>]*>([\s\S]*?)<\/script>/gi)];
  for (let i = 0; i < matches.length; i++) {
    const code = matches[i][1].trim();
    if (!code) continue;
    new vm.Script(code, { filename: `${path.relative(ROOT, file)}#script-${i}` });
    scriptCount++;
  }
}
console.log(`✔ Validated ${scriptCount} inline <script> block(s) across ${htmlFiles.length} HTML file(s)`);

// 6. Release tag matches package.json and CHANGELOG.md (tag builds only)
if (process.env.GITHUB_REF_TYPE === "tag") {
  const tag = process.env.GITHUB_REF_NAME;
  if (tag !== `v${pkg.version}`) {
    throw new Error(`Tag "${tag}" does not match package.json version "${pkg.version}".`);
  }
  const changelog = fs.readFileSync(path.join(ROOT, "CHANGELOG.md"), "utf8");
  if (!changelog.includes(`\n## [${pkg.version}]`)) {
    throw new Error(`CHANGELOG.md has no "## [${pkg.version}]" entry.`);
  }
  console.log(`✔ Tag ${tag} matches package.json and CHANGELOG.md`);
}
