// In-VM agent of the remote test runner.
//
// The image already holds /opt/repo/infrastructure/node_modules. The client sends sources:
//   POST /sync?workspace=<name>   body: tar.gz of infrastructure/ paths (common/, the workspace, root configs)
//   POST /run                     body: {"workspace": "<name>", "args": ["--ci", ...]}
//                                 response: the command's output, streamed, then one trailer line
//                                 "__REMOTE_EXIT__ <exit code> <duration ms>"
//   GET  /info                    lock file hash of the image, busy flag
// Commands run as uid 1000 in the workspace directory, with an environment of PATH/HOME/CI only,
// and cannot reach the metadata endpoint (policy routing, see ensureMetadataBlocked).
import { execFileSync, spawn } from 'node:child_process';
import { readFileSync, readdirSync, rmSync } from 'node:fs';
import { createServer } from 'node:http';
import path from 'node:path';

const PORT = Number(process.env.AGENT_PORT ?? '8080');
const HOOK_PREFIX = '/aws/lambda-microvms/runtime/v1';
const REPO = '/opt/repo/infrastructure';
const SANDBOX_UID = 1000;
const SANDBOX_GID = 1000;
const WORKSPACE_PATTERN = /^[a-z0-9][a-z0-9-]{0,99}$/;
const RUN_TIMEOUT_MS = 30 * 60 * 1000;
const LOCK_SHA256 = readFileSync('/opt/lock.sha256', 'utf8').trim();

let busy = false;

const log = (message, fields = {}) =>
  console.log(JSON.stringify({ time: new Date().toISOString(), message, ...fields }));

function send(res, status, body) {
  const payload = JSON.stringify(body ?? {});
  res.writeHead(status, { 'content-type': 'application/json', 'content-length': Buffer.byteLength(payload) });
  res.end(payload);
}

async function readJson(req) {
  const chunks = [];
  for await (const chunk of req) chunks.push(chunk);
  return chunks.length === 0 ? undefined : JSON.parse(Buffer.concat(chunks).toString('utf8'));
}

// ---- Isolation ------------------------------------------------------------------------
// The metadata endpoint gives the execution role credentials to any process. netfilter is not
// usable in the MicroVM kernel (iptables owner match and nftables both fail), so a uidrange rule
// sends uid 1000 lookups to a table where link-local addresses are unreachable.
const LINK_LOCAL = '169.254.0.0/16';
const ROUTE_TABLE = '100';
const UID_RANGE = `${SANDBOX_UID}-${SANDBOX_UID}`;

function ensureMetadataBlocked() {
  let routes = '';
  try {
    routes = execFileSync('ip', ['route', 'show', 'table', ROUTE_TABLE], { encoding: 'utf8', stdio: 'pipe' });
  } catch {
    // "FIB table does not exist" until the first route is added.
  }
  if (!routes.includes(`unreachable ${LINK_LOCAL}`)) {
    execFileSync('ip', ['route', 'add', 'unreachable', LINK_LOCAL, 'table', ROUTE_TABLE], { stdio: 'pipe' });
  }
  const rules = execFileSync('ip', ['rule', 'show'], { encoding: 'utf8' });
  if (!rules.includes(`uidrange ${UID_RANGE} lookup ${ROUTE_TABLE}`)) {
    execFileSync('ip', ['rule', 'add', 'uidrange', UID_RANGE, 'lookup', ROUTE_TABLE, 'priority', '100'], { stdio: 'pipe' });
    log('metadata endpoint blocked for the test user', { cidr: LINK_LOCAL });
  }
}

// ---- Sources --------------------------------------------------------------------------

/** Remove everything the client owns (sources) so deleted files do not linger; keep node_modules. */
function clearSources(workspace) {
  const workspaceDir = path.join(REPO, 'workspaces', workspace);
  for (const dir of [path.join(REPO, 'common'), workspaceDir]) {
    let entries = [];
    try {
      entries = readdirSync(dir);
    } catch {
      continue;
    }
    for (const entry of entries) {
      if (entry === 'node_modules' || (dir === workspaceDir && entry === 'package.json')) continue;
      rmSync(path.join(dir, entry), { recursive: true, force: true });
    }
  }
}

/** Extract the request body (tar.gz) into the repository. */
function extract(req) {
  return new Promise((resolve, reject) => {
    const tar = spawn('tar', ['-xzf', '-', '-C', REPO, '--no-same-owner'], { stdio: ['pipe', 'ignore', 'pipe'] });
    let stderr = '';
    let bytes = 0;
    tar.stderr.on('data', (d) => (stderr += d));
    req.on('data', (chunk) => (bytes += chunk.length));
    req.pipe(tar.stdin);
    tar.on('error', reject);
    tar.on('close', (code) => (code === 0 ? resolve(bytes) : reject(new Error(`tar exited ${code}: ${stderr.trim()}`))));
  });
}

async function sync(req, res, workspace) {
  const started = Date.now();
  clearSources(workspace);
  const bytes = await extract(req);
  // Sources belong to the test user, which writes snapshots, cdk.out and coverage there.
  execFileSync('chown', ['-R', `${SANDBOX_UID}:${SANDBOX_GID}`, path.join(REPO, 'common')]);
  execFileSync('find', [path.join(REPO, 'workspaces', workspace), '-path', '*/node_modules', '-prune', '-o',
    '-exec', 'chown', `${SANDBOX_UID}:${SANDBOX_GID}`, '{}', '+']);
  const ms = Date.now() - started;
  log('synced', { workspace, bytes, ms });
  send(res, 200, { workspace, bytes, ms });
}

// ---- Run ------------------------------------------------------------------------------

function run(res, workspace, args) {
  ensureMetadataBlocked();
  const cwd = path.join(REPO, 'workspaces', workspace);
  const started = Date.now();
  res.writeHead(200, { 'content-type': 'text/plain; charset=utf-8', 'cache-control': 'no-store' });
  const child = spawn('npx', ['--no-install', 'jest', ...args], {
    cwd,
    uid: SANDBOX_UID,
    gid: SANDBOX_GID,
    detached: true,
    env: {
      PATH: '/usr/local/bin:/usr/bin:/bin',
      HOME: '/tmp/test-home',
      CI: 'true',
      FORCE_COLOR: '1',
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  const timer = setTimeout(() => {
    try {
      process.kill(-child.pid, 'SIGKILL');
    } catch {
      // already gone
    }
  }, RUN_TIMEOUT_MS);
  child.stdout.on('data', (d) => res.write(d));
  child.stderr.on('data', (d) => res.write(d));
  const finish = (code) => {
    clearTimeout(timer);
    busy = false;
    const ms = Date.now() - started;
    log('run finished', { workspace, code, ms });
    res.end(`\n__REMOTE_EXIT__ ${code} ${ms}\n`);
  };
  child.on('error', (error) => {
    res.write(`agent: ${String(error)}\n`);
    finish(127);
  });
  child.on('close', (code, signal) => finish(code ?? (signal ? 128 : 1)));
}

// ---- HTTP -----------------------------------------------------------------------------

const server = createServer(async (req, res) => {
  try {
    const url = new URL(req.url ?? '/', 'http://localhost');
    const { pathname } = url;

    if (pathname === `${HOOK_PREFIX}/ready`) return send(res, 200, { ready: true });
    if (pathname === `${HOOK_PREFIX}/validate`) {
      // Touch what a test run touches, so Lambda prefetches those snapshot pages later.
      execFileSync('node', ['-e', "require('aws-cdk-lib'); require('typescript'); require('jest/package.json'); require('ts-jest')"], {
        cwd: REPO,
        stdio: 'ignore',
      });
      return send(res, 200, { validated: true });
    }
    if (pathname === `${HOOK_PREFIX}/run`) {
      ensureMetadataBlocked();
      log('run hook');
      return send(res, 200, {});
    }
    if (pathname.startsWith(`${HOOK_PREFIX}/`)) return send(res, 200, {});

    if (pathname === '/info' && req.method === 'GET') {
      return send(res, 200, { lockSha256: LOCK_SHA256, busy });
    }

    const workspace = url.searchParams.get('workspace') ?? '';
    if (pathname === '/sync' && req.method === 'POST') {
      if (!WORKSPACE_PATTERN.test(workspace)) return send(res, 400, { error: 'invalid workspace' });
      if (busy) return send(res, 409, { error: 'a run is in progress' });
      return await sync(req, res, workspace);
    }
    if (pathname === '/run' && req.method === 'POST') {
      const body = (await readJson(req)) ?? {};
      if (!WORKSPACE_PATTERN.test(body.workspace ?? '')) return send(res, 400, { error: 'invalid workspace' });
      const args = Array.isArray(body.args) ? body.args.filter((a) => typeof a === 'string') : [];
      if (busy) return send(res, 409, { error: 'a run is in progress' });
      busy = true;
      return run(res, body.workspace, args);
    }
    return send(res, 404, { error: 'Not found' });
  } catch (error) {
    busy = false;
    log('request failed', { error: String(error) });
    if (!res.headersSent) return send(res, 500, { error: String(error) });
    res.end(`\nagent: ${String(error)}\n__REMOTE_EXIT__ 1 0\n`);
  }
});

// Install the isolation rule before the image snapshot; /run hooks and runs check it again.
try {
  ensureMetadataBlocked();
} catch (error) {
  log('could not block the metadata endpoint at start', { error: String(error) });
}
server.listen(PORT, () => log('agent listening', { port: PORT, lockSha256: LOCK_SHA256 }));
