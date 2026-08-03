import { readdir, readFile, stat } from "node:fs/promises";
import path from "node:path";

const root = path.resolve(import.meta.dirname, "..");
const packageJson = JSON.parse(await readFile(path.join(root, "package.json"), "utf8"));
const scripts = new Set(Object.keys(packageJson.scripts ?? {}));
const requiredFiles = [
  "README.md",
  "LICENSE",
  "TRADEMARKS.md",
  "CONTRIBUTING.md",
  "SECURITY.md",
  "artifacts/README.md",
  "docs/product.md",
  "docs/sync-modes.md",
  "docs/supported-sites.md",
  "docs/privacy.md",
  "dev-docs/architecture.md",
  "dev-docs/product-invariants.md",
  "dev-docs/testing.md",
];
const markdownRoots = [
  "README.md",
  "AGENTS.md",
  "CONTRIBUTING.md",
  "SECURITY.md",
  "docs",
  "dev-docs",
  ".github",
];

const failures = [];
const pendingChecks = [];
if (packageJson.license !== "AGPL-3.0-only") {
  failures.push(
    "package.json: license must match the repository AGPL-3.0-only license",
  );
}
for (const required of requiredFiles) {
  if (!(await exists(path.join(root, required)))) {
    failures.push(`${required}: required living document is missing`);
  }
}

const markdownFiles = [];
for (const entry of markdownRoots) {
  const absolute = path.join(root, entry);
  if (await exists(absolute)) {
    await collectMarkdown(absolute, markdownFiles);
  }
}

for (const file of markdownFiles) {
  const source = await readFile(file, "utf8");
  const relativeFile = toPosix(path.relative(root, file));
  checkLinks(source, file, relativeFile);
  checkNpmCommands(source, relativeFile);
}

const experimentDir = path.join(root, "dev-docs", "experiments");
if (await exists(experimentDir)) {
  for (const entry of await readdir(experimentDir, { withFileTypes: true })) {
    if (
      entry.isFile() &&
      entry.name.endsWith(".md") &&
      entry.name !== "README.md" &&
      !/^\d{4}-\d{2}-\d{2}-.+\.md$/u.test(entry.name)
    ) {
      failures.push(
        `dev-docs/experiments/${entry.name}: dated reports must start with YYYY-MM-DD-`,
      );
    }
  }
}

await Promise.all(pendingChecks);

if (failures.length > 0) {
  console.error(`Documentation check failed with ${failures.length} issue(s):`);
  for (const failure of failures) {
    console.error(`- ${failure}`);
  }
  process.exitCode = 1;
} else {
  console.log(
    `Documentation check passed: ${markdownFiles.length} Markdown files, local links and npm commands verified.`,
  );
}

async function collectMarkdown(target, output) {
  const info = await stat(target);
  if (info.isFile()) {
    if (target.endsWith(".md")) {
      output.push(target);
    }
    return;
  }

  for (const entry of await readdir(target, { withFileTypes: true })) {
    if (entry.name === "node_modules" || entry.name === ".git") {
      continue;
    }
    await collectMarkdown(path.join(target, entry.name), output);
  }
}

function checkLinks(source, file, relativeFile) {
  const linkPattern = /!?\[[^\]]*\]\(([^)]+)\)/gu;
  for (const match of source.matchAll(linkPattern)) {
    const rawTarget = match[1].trim();
    if (
      rawTarget.startsWith("#") ||
      /^(?:https?:|mailto:|data:|javascript:)/iu.test(rawTarget)
    ) {
      continue;
    }

    const withoutTitle = rawTarget.startsWith("<")
      ? rawTarget.slice(1, rawTarget.indexOf(">"))
      : rawTarget.split(/\s+["']/u, 1)[0];
    const encodedPath = withoutTitle.split("#", 1)[0];
    if (!encodedPath) {
      continue;
    }

    let decodedPath;
    try {
      decodedPath = decodeURIComponent(encodedPath);
    } catch {
      failures.push(`${relativeFile}: invalid URL encoding in ${rawTarget}`);
      continue;
    }

    if (path.isAbsolute(decodedPath) || /^[A-Za-z]:[\\/]/u.test(decodedPath)) {
      failures.push(`${relativeFile}: local documentation links must be relative: ${rawTarget}`);
      continue;
    }

    const resolved = path.resolve(path.dirname(file), decodedPath);
    if (!isInsideRoot(resolved)) {
      failures.push(`${relativeFile}: link escapes the repository: ${rawTarget}`);
      continue;
    }
    pendingExistenceCheck(resolved, relativeFile, rawTarget);
  }
}

function pendingExistenceCheck(resolved, relativeFile, rawTarget) {
  pendingChecks.push(
    exists(resolved).then((present) => {
      if (!present) {
        failures.push(`${relativeFile}: missing local link target ${rawTarget}`);
      }
    }),
  );
}

function checkNpmCommands(source, relativeFile) {
  const commandPattern = /npm run ([a-zA-Z0-9:_-]+)/gu;
  for (const match of source.matchAll(commandPattern)) {
    if (!scripts.has(match[1])) {
      failures.push(`${relativeFile}: documents unknown npm script ${match[1]}`);
    }
  }
}

function isInsideRoot(candidate) {
  const relative = path.relative(root, candidate);
  return relative === "" || (!relative.startsWith("..") && !path.isAbsolute(relative));
}

function toPosix(value) {
  return value.split(path.sep).join("/");
}

async function exists(candidate) {
  try {
    await stat(candidate);
    return true;
  } catch (error) {
    if (error?.code === "ENOENT") {
      return false;
    }
    throw error;
  }
}
