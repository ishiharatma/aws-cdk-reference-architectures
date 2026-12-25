#!/usr/bin/env node
/**
 * Lints infrastructure/workspaces one workspace per ESLint process.
 *
 * eslint.config.mjs uses typed linting (projectService), which keeps the TypeScript program of every
 * workspace it has seen in memory. One process for all workspaces runs out of heap; a process per
 * workspace releases the memory when it ends.
 *
 *   node scripts/lint-workspaces.mjs                      # every workspace
 *   node scripts/lint-workspaces.mjs iam-basics s3-basics # only these
 *   node scripts/lint-workspaces.mjs --changed            # workspaces that differ from origin/main
 *   node scripts/lint-workspaces.mjs --changed main
 *   node scripts/lint-workspaces.mjs --jobs 4             # default: from free memory
 *
 * Errors and warnings both fail the run (--max-warnings 0). Exit codes: 0 clean, 1 findings,
 * 2 wrong arguments or an ESLint crash.
 */
import { execFileSync, spawn } from 'node:child_process';
import fs from 'node:fs';
import { createRequire } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const INFRA = path.join(REPO_ROOT, 'infrastructure');
const WORKSPACES = path.join(INFRA, 'workspaces');
const GIB = 1024 ** 3;
// One process peaks at about 2 GiB for the larger workspaces.
const MEMORY_PER_JOB = 2.5 * GIB;

function usage(message) {
  console.error(message);
  process.exit(2);
}

/** MemAvailable counts reclaimable cache, which os.freemem() does not on Linux. */
function availableMemory() {
  try {
    const kib = /^MemAvailable:\s+(\d+)/m.exec(fs.readFileSync('/proc/meminfo', 'utf8'));
    if (kib) return Number(kib[1]) * 1024;
  } catch {
    // Not Linux.
  }
  return os.freemem();
}

const allWorkspaces = fs
  .readdirSync(WORKSPACES, { withFileTypes: true })
  .filter((entry) => entry.isDirectory() && fs.existsSync(path.join(WORKSPACES, entry.name, 'package.json')))
  .map((entry) => entry.name)
  .sort();

let jobs = Math.max(1, Math.min(Math.floor(availableMemory() / MEMORY_PER_JOB), Math.ceil(os.cpus().length / 2)));
let changedBase;
const names = [];
const args = process.argv.slice(2);
for (let i = 0; i < args.length; i++) {
  if (args[i] === '--jobs') {
    jobs = Number(args[++i]);
    if (!Number.isInteger(jobs) || jobs < 1) usage('--jobs needs a positive integer');
  } else if (args[i] === '--changed') {
    changedBase = args[i + 1] && !args[i + 1].startsWith('--') ? args[++i] : 'origin/main';
  } else if (args[i].startsWith('--')) {
    usage(`Unknown option: ${args[i]}`);
  } else {
    names.push(args[i]);
  }
}
if (changedBase && names.length > 0) usage('Use either --changed or workspace names, not both');

const unknown = names.filter((name) => !allWorkspaces.includes(name));
if (unknown.length > 0) usage(`Not a workspace: ${unknown.join(', ')}`);

let targets = names.length > 0 ? names : allWorkspaces;
if (changedBase) {
  const git = (...gitArgs) => execFileSync('git', gitArgs, { cwd: REPO_ROOT, encoding: 'utf8' }).split('\n');
  let files;
  try {
    const base = git('merge-base', changedBase, 'HEAD')[0];
    files = [
      ...git('diff', '--name-only', base, '--', 'infrastructure/workspaces'),
      ...git('ls-files', '--others', '--exclude-standard', '--', 'infrastructure/workspaces'),
    ];
  } catch {
    usage(`Cannot compare with ${changedBase}`);
  }
  const touched = new Set(files.filter((file) => file.endsWith('.ts')).map((file) => file.split('/')[2]));
  targets = allWorkspaces.filter((name) => touched.has(name));
}
if (targets.length === 0) {
  console.log('No workspace to lint.');
  process.exit(0);
}

const eslint = path.join(path.dirname(createRequire(path.join(INFRA, 'package.json')).resolve('eslint/package.json')), 'bin/eslint.js');

function lint(name) {
  return new Promise((resolve) => {
    const started = Date.now();
    const child = spawn(
      process.execPath,
      [eslint, `workspaces/${name}/**/*.ts`, '--max-warnings', '0', '--no-error-on-unmatched-pattern'],
      { cwd: INFRA }
    );
    let output = '';
    child.stdout.on('data', (data) => (output += data));
    child.stderr.on('data', (data) => (output += data));
    child.on('error', (error) => (output += error.message));
    child.on('close', (code) => {
      const seconds = Math.round((Date.now() - started) / 1000);
      const status = code === 0 ? 'ok' : code === 1 ? 'findings' : 'crashed';
      console.log(`[${status}] ${name} (${seconds}s)`);
      if (code !== 0) console.log(output.trimEnd());
      resolve({ name, status });
    });
  });
}

console.log(`Linting ${targets.length} workspace(s), ${jobs} at a time`);
const queue = [...targets];
const results = [];
await Promise.all(
  Array.from({ length: Math.min(jobs, queue.length) }, async () => {
    while (queue.length > 0) results.push(await lint(queue.shift()));
  })
);

const by = (status) => results.filter((result) => result.status === status).map((result) => result.name).sort();
console.log(`\n${by('ok').length} clean, ${by('findings').length} with findings, ${by('crashed').length} crashed`);
if (by('findings').length > 0) console.log(`Findings: ${by('findings').join(', ')}`);
if (by('crashed').length > 0) console.log(`Crashed: ${by('crashed').join(', ')}`);
process.exit(by('crashed').length > 0 ? 2 : by('findings').length > 0 ? 1 : 0);
