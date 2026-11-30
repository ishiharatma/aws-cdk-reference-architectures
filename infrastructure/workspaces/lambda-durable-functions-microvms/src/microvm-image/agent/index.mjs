// In-VM agent of the sandbox job workflow.
//
// It answers the Lambda MicroVMs lifecycle hooks and runs the job's commands:
// - plan: the order arrives in the /run hook payload when the workflow launches the MicroVM.
// - apply: the order is POSTed to /jobs/apply through the MicroVM endpoint after resume.
// Each command runs as uid 1000 in /workspace with an empty environment, so it cannot read the
// execution role credentials the agent itself uses. The agent reports the result by completing
// the durable callback named in the order, and sends heartbeats while the command runs so the
// workflow notices a dead sandbox before the command's own time limit.
import { execFileSync, spawn } from 'node:child_process';
import { createServer } from 'node:http';
import {
  LambdaClient,
  SendDurableExecutionCallbackFailureCommand,
  SendDurableExecutionCallbackHeartbeatCommand,
  SendDurableExecutionCallbackSuccessCommand,
} from '@aws-sdk/client-lambda';

const PORT = Number(process.env.AGENT_PORT ?? '8080');
// Lifecycle hooks are POSTs under this prefix, not bare paths.
const HOOK_PREFIX = '/aws/lambda-microvms/runtime/v1';
const WORKSPACE = '/workspace';
const SANDBOX_UID = 1000;
const SANDBOX_GID = 1000;
const MAX_OUTPUT_CHARS = 8192;

const lambda = new LambdaClient({ region: process.env.CALLBACK_REGION || undefined });
/** Callback IDs already accepted, so a repeated dispatch does not run a command twice. */
const accepted = new Set();

const log = (message, fields = {}) =>
  console.log(JSON.stringify({ time: new Date().toISOString(), message, ...fields }));

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

async function readJson(req) {
  const chunks = [];
  for await (const chunk of req) chunks.push(chunk);
  if (chunks.length === 0) return undefined;
  return JSON.parse(Buffer.concat(chunks).toString('utf8'));
}

function send(res, status, body) {
  const payload = JSON.stringify(body ?? {});
  res.writeHead(status, {
    'content-type': 'application/json',
    'content-length': Buffer.byteLength(payload),
  });
  res.end(payload);
}

function isOrder(value) {
  return (
    typeof value === 'object' &&
    value !== null &&
    typeof value.jobId === 'string' &&
    (value.phase === 'plan' || value.phase === 'apply') &&
    typeof value.callbackId === 'string' &&
    value.callbackId.length > 0 &&
    typeof value.command === 'string' &&
    Number.isInteger(value.timeoutSeconds) &&
    value.timeoutSeconds > 0 &&
    Number.isInteger(value.heartbeatSeconds) &&
    value.heartbeatSeconds > 0
  );
}

/** Retry a callback API call a few times; the result is lost if every attempt fails. */
async function withRetries(name, fn) {
  for (let attempt = 1; ; attempt++) {
    try {
      return await fn();
    } catch (error) {
      log(`${name} failed`, { attempt, error: String(error) });
      if (attempt >= 5) throw error;
      await sleep(1000 * 2 ** attempt);
    }
  }
}

// The MicroVM metadata endpoint serves the execution role's credentials to anyone who asks for
// a token (verified: uid 1000 got them). Job commands must not, so link-local traffic from the
// sandbox user is rejected. The agent itself (root) still uses the endpoint.
const LINK_LOCAL = '169.254.0.0/16';
// Policy routing, not netfilter: the MicroVM kernel rejected both the iptables owner match
// ("Extension owner revision 0 not supported") and an nftables ruleset ("Operation not
// supported"). A uidrange rule sends the sandbox user's lookups to a table where link-local
// addresses are unreachable; other addresses fall through to the main table.
const ROUTE_TABLE = '100';
const UID_RANGE = `${SANDBOX_UID}-${SANDBOX_UID}`;

/** Make sure the block is in place; throws when it cannot be installed. */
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
    log('metadata endpoint blocked for the sandbox user', { cidr: LINK_LOCAL });
  }
}

/** Report an agent-side failure without running the command. */
async function reportFailure(callbackId, errorType, error) {
  try {
    await withRetries('callback failure', () =>
      lambda.send(
        new SendDurableExecutionCallbackFailureCommand({
          CallbackId: callbackId,
          Error: { ErrorType: errorType, ErrorMessage: String(error).slice(0, 500) },
        })
      )
    );
  } catch (err) {
    log('could not report the failure', { error: String(err) });
  }
}

/** Run one command and complete the order's callback with its result. */
function runPhase(order) {
  try {
    ensureMetadataBlocked();
  } catch (error) {
    // Fail closed: never run a job command that could read the execution role credentials.
    log('isolation check failed', { jobId: order.jobId, phase: order.phase, error: String(error) });
    void reportFailure(order.callbackId, 'IsolationError', error);
    return;
  }

  const { jobId, phase, callbackId, command, timeoutSeconds, heartbeatSeconds } = order;
  const started = Date.now();
  let output = '';
  let truncated = false;
  let timedOut = false;

  const heartbeat = () =>
    lambda
      .send(new SendDurableExecutionCallbackHeartbeatCommand({ CallbackId: callbackId }))
      .catch((error) => log('heartbeat failed', { jobId, phase, error: String(error) }));
  void heartbeat();
  const heartbeatTimer = setInterval(heartbeat, heartbeatSeconds * 1000);

  const append = (chunk) => {
    output += chunk.toString('utf8');
    if (output.length > MAX_OUTPUT_CHARS) {
      output = output.slice(-MAX_OUTPUT_CHARS);
      truncated = true;
    }
  };

  log('phase started', { jobId, phase, timeoutSeconds });
  const child = spawn('/bin/bash', ['-c', command], {
    cwd: WORKSPACE,
    uid: SANDBOX_UID,
    gid: SANDBOX_GID,
    // Own process group, so the time limit kills everything the command started.
    detached: true,
    env: {
      PATH: '/usr/local/bin:/usr/bin:/bin',
      HOME: WORKSPACE,
      LANG: 'C.UTF-8',
      JOB_ID: jobId,
      JOB_PHASE: phase,
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  child.stdout.on('data', append);
  child.stderr.on('data', append);

  const killTimer = setTimeout(() => {
    timedOut = true;
    try {
      process.kill(-child.pid, 'SIGKILL');
    } catch (error) {
      log('kill failed', { jobId, phase, error: String(error) });
    }
  }, timeoutSeconds * 1000);

  const finish = async (exitCode, spawnError) => {
    clearTimeout(killTimer);
    clearInterval(heartbeatTimer);
    const durationMs = Date.now() - started;
    log('phase finished', { jobId, phase, exitCode, timedOut, durationMs });
    try {
      if (spawnError) {
        await reportFailure(callbackId, 'SpawnError', spawnError);
        return;
      }
      const result = {
        phase,
        exitCode: timedOut ? -1 : exitCode,
        timedOut,
        durationMs,
        output,
        outputTruncated: truncated,
      };
      await withRetries('callback success', () =>
        lambda.send(
          new SendDurableExecutionCallbackSuccessCommand({
            CallbackId: callbackId,
            Result: Buffer.from(JSON.stringify(result)),
          })
        )
      );
    } catch (error) {
      // The workflow's heartbeat timeout turns this into <PHASE>_NO_RESPONSE.
      log('could not report the result', { jobId, phase, error: String(error) });
    }
  };

  let done = false;
  child.on('error', (error) => {
    if (done) return;
    done = true;
    void finish(-1, error);
  });
  child.on('close', (code, signal) => {
    if (done) return;
    done = true;
    void finish(code ?? (signal ? 128 : -1));
  });
}

/** Accept an order once per callback ID. Returns false for an invalid order. */
function accept(order) {
  if (!isOrder(order)) return false;
  if (accepted.has(order.callbackId)) {
    log('duplicate order ignored', { jobId: order.jobId, phase: order.phase });
    return true;
  }
  accepted.add(order.callbackId);
  runPhase(order);
  return true;
}

const server = createServer(async (req, res) => {
  try {
    const { pathname } = new URL(req.url ?? '/', 'http://localhost');

    if (pathname === `${HOOK_PREFIX}/ready` || pathname === `${HOOK_PREFIX}/validate`) {
      return send(res, 200, { ready: true });
    }
    if (pathname === `${HOOK_PREFIX}/run` && req.method === 'POST') {
      // Body: { microvmId, runHookPayload }, where runHookPayload is the string given to RunMicrovm.
      const body = (await readJson(req)) ?? {};
      let order;
      try {
        order = JSON.parse(body.runHookPayload ?? '');
      } catch {
        order = undefined;
      }
      log('run hook', { microvmId: body.microvmId });
      // A non-200 answer makes the platform terminate the MicroVM.
      return accept(order) ? send(res, 200, { started: true }) : send(res, 400, { error: 'Invalid order' });
    }
    if (
      [`${HOOK_PREFIX}/suspend`, `${HOOK_PREFIX}/resume`, `${HOOK_PREFIX}/terminate`].includes(pathname)
    ) {
      log(`${pathname.slice(HOOK_PREFIX.length + 1)} hook`);
      return send(res, 200, {});
    }

    // Reached through the MicroVM endpoint with an X-aws-proxy-auth token from the workflow.
    if (pathname === '/jobs/apply' && req.method === 'POST') {
      const order = await readJson(req);
      if (order?.phase !== 'apply') return send(res, 400, { error: 'Expected an apply order' });
      return accept(order) ? send(res, 202, { accepted: true }) : send(res, 400, { error: 'Invalid order' });
    }
    if (pathname === '/healthz') return send(res, 200, { ok: true });

    return send(res, 404, { error: 'Not found' });
  } catch (error) {
    log('request failed', { error: String(error) });
    return send(res, 500, { error: 'Internal error' });
  }
});

server.listen(PORT, () => log('agent listening', { port: PORT }));
// Install the block before the image snapshot as well; runPhase checks it again for every order.
try {
  ensureMetadataBlocked();
} catch (error) {
  log('could not block the metadata endpoint at start', { error: String(error) });
}
