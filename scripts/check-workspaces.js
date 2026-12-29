#!/usr/bin/env node
/**
 * Checks every CDK workspace under infrastructure/workspaces against the
 * repository's completion criteria that can be verified mechanically:
 *
 *   1. README.md and README.ja.md both exist and have the same number of
 *      level-2 ("## ") headings (fenced code blocks are ignored).
 *   2. test/snapshot and test/unit directories exist.
 *   3. cdk.json sets "@aws-cdk/aws-ec2:restrictDefaultSecurityGroup" to true.
 *
 * A directory without package.json holds only the diagram of a planned
 * pattern and is skipped, the same rule as scripts/check-patterns.js.
 *
 *   node scripts/check-workspaces.js            # report findings, exit 0
 *   node scripts/check-workspaces.js --strict   # exit 1 when anything is found
 *
 * On GitHub Actions each finding is also printed as a warning annotation
 * (or an error annotation with --strict).
 */
const fs = require("fs");
const path = require("path");

const ROOT = path.resolve(__dirname, "..");
const WORKSPACES = path.join(ROOT, "infrastructure", "workspaces");
const STRICT = process.argv.includes("--strict");
const ON_ACTIONS = process.env.GITHUB_ACTIONS === "true";
const SG_FLAG = "@aws-cdk/aws-ec2:restrictDefaultSecurityGroup";

/** Counts "## " headings outside fenced code blocks. */
function countH2(file) {
  let inFence = false;
  let count = 0;
  for (const line of fs.readFileSync(file, "utf8").split(/\r?\n/)) {
    if (/^\s*(```|~~~)/.test(line)) {
      inFence = !inFence;
      continue;
    }
    if (!inFence && /^## /.test(line)) count += 1;
  }
  return count;
}

/** Returns the findings for one workspace as { file, message } objects. */
function checkWorkspace(name) {
  const dir = path.join(WORKSPACES, name);
  const rel = (p) => path.posix.join("infrastructure/workspaces", name, p);
  const findings = [];

  const en = path.join(dir, "README.md");
  const ja = path.join(dir, "README.ja.md");
  if (!fs.existsSync(en)) findings.push({ file: rel(""), message: "README.md is missing" });
  if (!fs.existsSync(ja)) findings.push({ file: rel(""), message: "README.ja.md is missing" });
  if (fs.existsSync(en) && fs.existsSync(ja)) {
    const enCount = countH2(en);
    const jaCount = countH2(ja);
    if (enCount !== jaCount) {
      findings.push({
        file: rel("README.ja.md"),
        message: `README.md has ${enCount} "## " sections but README.ja.md has ${jaCount}`,
      });
    }
  }

  for (const sub of ["snapshot", "unit"]) {
    if (!fs.existsSync(path.join(dir, "test", sub))) {
      findings.push({ file: rel("test"), message: `test/${sub} is missing` });
    }
  }

  const cdkJson = path.join(dir, "cdk.json");
  if (!fs.existsSync(cdkJson)) {
    findings.push({ file: rel(""), message: "cdk.json is missing" });
  } else {
    let context;
    try {
      context = JSON.parse(fs.readFileSync(cdkJson, "utf8")).context || {};
    } catch (error) {
      findings.push({ file: rel("cdk.json"), message: `cdk.json is not valid JSON: ${error.message}` });
    }
    if (context && context[SG_FLAG] !== true) {
      findings.push({ file: rel("cdk.json"), message: `context "${SG_FLAG}" is not true` });
    }
  }

  return findings;
}

const workspaces = fs
  .readdirSync(WORKSPACES)
  .filter((name) => fs.existsSync(path.join(WORKSPACES, name, "package.json")))
  .sort();

const all = workspaces.flatMap((name) => checkWorkspace(name).map((f) => ({ name, ...f })));

for (const { name, file, message } of all) {
  console.log(`${name}: ${message}`);
  if (ON_ACTIONS) console.log(`::${STRICT ? "error" : "warning"} file=${file}::${message}`);
}

const affected = new Set(all.map((f) => f.name)).size;
console.log(`${workspaces.length} workspaces checked, ${all.length} findings in ${affected} workspaces`);
if (STRICT && all.length > 0) process.exit(1);
