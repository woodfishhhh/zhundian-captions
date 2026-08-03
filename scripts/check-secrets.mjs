import { readdir, readFile } from "node:fs/promises";
import path from "node:path";

const root = path.resolve(import.meta.dirname, "..");
const excludedDirectories = new Set([
  ".git",
  ".playwright-profile",
  "node_modules",
  "work",
]);
const inspectedExtensions = new Set([
  ".cjs",
  ".css",
  ".html",
  ".js",
  ".json",
  ".md",
  ".mjs",
  ".ts",
  ".yaml",
  ".yml",
]);
const credential = process.env.STEPFUN_API_KEY?.trim();
const suspiciousLiteral =
  /(?:api[_-]?key|authorization|bearer|token)\s*[:=]\s*["'](?!\$\{|<|\[REDACTED|your-)[A-Za-z0-9_./+~-]{20,}["']/giu;
const failures = [];
let inspected = 0;

await walk(root);

if (failures.length > 0) {
  console.error(`Secret check failed with ${failures.length} issue(s):`);
  for (const failure of failures) {
    console.error(`- ${failure}`);
  }
  process.exitCode = 1;
} else {
  const exactCredentialMessage = credential
    ? "; configured STEPFUN_API_KEY is absent from inspected files"
    : "";
  console.log(`Secret check passed: ${inspected} files inspected${exactCredentialMessage}.`);
}

async function walk(directory) {
  for (const entry of await readdir(directory, { withFileTypes: true })) {
    if (entry.isDirectory() && excludedDirectories.has(entry.name)) {
      continue;
    }
    const absolute = path.join(directory, entry.name);
    if (entry.isDirectory()) {
      await walk(absolute);
      continue;
    }
    if (!entry.isFile() || !inspectedExtensions.has(path.extname(entry.name))) {
      continue;
    }

    inspected += 1;
    const source = await readFile(absolute, "utf8");
    const relative = path.relative(root, absolute).split(path.sep).join("/");
    if (credential && credential.length >= 16 && source.includes(credential)) {
      failures.push(`${relative}: contains the configured STEPFUN_API_KEY`);
    }
    for (const match of source.matchAll(suspiciousLiteral)) {
      failures.push(`${relative}: possible hard-coded credential near offset ${match.index}`);
    }
  }
}
