#!/usr/bin/env node
// Run a workspace's Jest tests in a Lambda MicroVM and stream the result back.
//
// Usage (from anywhere in the repository):
//   node infrastructure/workspaces/lambda-microvms-remote-test-runner/scripts/remote-test.mjs run <workspace> [-- <jest args>]
//   node .../remote-test.mjs status
//   node .../remote-test.mjs stop
//
// Environment:
//   PROJECT, ENV   select the stack (default drillexercises / dev); AWS_PROFILE defaults to "${PROJECT}-${ENV}"
//
// One session MicroVM is reused across runs. It suspends itself when idle and the next request
// resumes it. Its ID is kept in .remote-test-state.json next to this script (git-ignored).
import { execFileSync, spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, readFileSync, writeFileSync, rmSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  CreateMicrovmAuthTokenCommand,
  GetMicrovmCommand,
  LambdaMicrovmsClient,
  ResourceNotFoundException,
  RunMicrovmCommand,
  TerminateMicrovmCommand,
} from '@aws-sdk/client-lambda-microvms';

const here = path.dirname(fileURLToPath(import.meta.url));
const INFRA = path.resolve(here, '..', '..', '..');
const STATE_FILE = path.join(here, '.remote-test-state.json');
const PROJECT = process.env.PROJECT || 'drillexercises';
const ENV = process.env.ENV || 'dev';
process.env.AWS_PROFILE ||= `${PROJECT}-${ENV}`;
const STACK = `${PROJECT}-${ENV}-lambda-microvms-remote-test-runner`;
/** Files at infrastructure/ that every workspace's tsconfig and Jest config read. */
const ROOT_FILES = ['tsconfig.base.json', 'tsconfig.json'];

const client = new LambdaMicrovmsClient({});
const t0 = Date.now();
const elapsed = () => `${((Date.now() - t0) / 1000).toFixed(1)}s`;
const info = (message) => process.stderr.write(`\x1b[36m[remote-test ${elapsed()}]\x1b[0m ${message}\n`);
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function stackOutputs() {
  const raw = execFileSync('aws', ['cloudformation', 'describe-stacks', '--stack-name', STACK,
    '--query', 'Stacks[0].Outputs', '--output', 'json'], { encoding: 'utf8' });
  return Object.fromEntries(JSON.parse(raw).map((o) => [o.OutputKey, o.OutputValue]));
}

const loadState = () => (existsSync(STATE_FILE) ? JSON.parse(readFileSync(STATE_FILE, 'utf8')) : {});
const saveState = (state) => writeFileSync(STATE_FILE, JSON.stringify(state, null, 2));

async function microvmState(id) {
  try {
    return (await client.send(new GetMicrovmCommand({ microvmIdentifier: id }))).state;
  } catch (error) {
    if (error instanceof ResourceNotFoundException) return undefined;
    throw error;
  }
}

/** Reuse the session MicroVM if it is alive; launch a new one otherwise. */
async function ensureSession(outputs) {
  const state = loadState();
  if (state.microvmId && state.imageArn === outputs.MicrovmImageArn) {
    const current = await microvmState(state.microvmId);
    if (current && !['TERMINATED', 'TERMINATING'].includes(current)) {
      info(`reusing ${state.microvmId} (${current})`);
      return state;
    }
  }
  info('launching a session MicroVM');
  const res = await client.send(new RunMicrovmCommand({
    imageIdentifier: outputs.MicrovmImageArn,
    executionRoleArn: outputs.MicrovmExecutionRoleArn,
    maximumDurationInSeconds: Number(outputs.SessionMaxDurationSeconds),
    idlePolicy: {
      maxIdleDurationSeconds: Number(outputs.SessionMaxIdleSeconds),
      suspendedDurationSeconds: Number(outputs.SessionSuspendedSeconds),
      // A request to a suspended session resumes it; no ResumeMicrovm call is needed.
      autoResumeEnabled: true,
    },
    logging: { cloudWatch: { logGroup: outputs.MicrovmLogGroupName } },
  }));
  const next = { microvmId: res.microvmId, endpoint: res.endpoint, imageArn: outputs.MicrovmImageArn };
  saveState(next);
  return next;
}

async function token(session, port) {
  const res = await client.send(new CreateMicrovmAuthTokenCommand({
    microvmIdentifier: session.microvmId,
    expirationInMinutes: 30,
    allowedPorts: [{ port }],
  }));
  return res.authToken['X-aws-proxy-auth'];
}

/** fetch with retries while the MicroVM proxy answers 502/503 (starting or resuming). */
async function request(session, authToken, pathAndQuery, init) {
  const host = session.endpoint.replace(/^https?:\/\//, '').replace(/\/+$/, '');
  for (let attempt = 1; ; attempt++) {
    try {
      const res = await fetch(`https://${host}${pathAndQuery}`, {
        ...init,
        headers: { ...(init.headers ?? {}), 'x-aws-proxy-auth': authToken },
      });
      if (![502, 503, 504].includes(res.status) || attempt >= 30) return res;
      await res.arrayBuffer();
    } catch (error) {
      if (attempt >= 30) throw error;
    }
    await sleep(1000);
  }
}

/** tar.gz of the git-tracked and untracked (not ignored) files the workspace's tests read. */
function packSources(workspace) {
  const listed = execFileSync('git', ['ls-files', '-co', '--exclude-standard', '-z', '--',
    'common', `workspaces/${workspace}`, ...ROOT_FILES], { cwd: INFRA, encoding: 'utf8', maxBuffer: 64 << 20 });
  // -c lists files deleted in the working tree too; tar would fail on them.
  const files = listed.split('\0').filter((f) => f && existsSync(path.join(INFRA, f)));
  const tar = execFileSync('tar', ['-czf', '-', '--null', '-T', '-'], {
    cwd: INFRA, input: files.join('\0'), maxBuffer: 512 << 20,
  });
  return { tar, files: files.length };
}

function localLockSha256() {
  return createHash('sha256').update(readFileSync(path.join(INFRA, 'package-lock.json'))).digest('hex');
}

async function run(workspace, jestArgs) {
  if (!existsSync(path.join(INFRA, 'workspaces', workspace, 'package.json'))) {
    throw new Error(`No workspace named ${workspace}`);
  }
  const outputs = stackOutputs();
  const port = Number(outputs.AgentPort);
  const packStarted = Date.now();
  const { tar, files } = packSources(workspace);
  info(`packed ${files} files, ${(tar.length / 1024).toFixed(0)} KiB in ${Date.now() - packStarted} ms`);

  const session = await ensureSession(outputs);
  const authToken = await token(session, port);

  const infoRes = await request(session, authToken, '/info', { method: 'GET' });
  const agentInfo = await infoRes.json();
  info(`agent ready (lock ${agentInfo.lockSha256.slice(0, 12)})`);
  if (agentInfo.lockSha256 !== localLockSha256()) {
    info('\x1b[33mwarning: package-lock.json differs from the image; redeploy the stack to rebuild node_modules\x1b[0m');
  }

  const syncRes = await request(session, authToken, `/sync?workspace=${encodeURIComponent(workspace)}`, {
    method: 'POST', headers: { 'content-type': 'application/gzip' }, body: tar,
  });
  const synced = await syncRes.json();
  if (!syncRes.ok) throw new Error(`sync failed: ${JSON.stringify(synced)}`);
  info(`synced (${synced.ms} ms in the MicroVM); running jest ${jestArgs.join(' ')}`);

  const runRes = await request(session, authToken, '/run', {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ workspace, args: jestArgs }),
  });
  if (!runRes.ok) throw new Error(`run failed: HTTP ${runRes.status} ${await runRes.text()}`);

  // Stream the output; the last line is the agent's trailer with the exit code.
  const decoder = new TextDecoder();
  let pending = '';
  let exit = { code: 1, ms: 0 };
  for await (const chunk of runRes.body) {
    pending += decoder.decode(chunk, { stream: true });
    const marker = pending.lastIndexOf('\n__REMOTE_EXIT__');
    if (marker >= 0) {
      process.stdout.write(pending.slice(0, marker + 1));
      const [, code, ms] = pending.slice(marker + 1).trim().split(/\s+/);
      exit = { code: Number(code), ms: Number(ms) };
      pending = '';
    } else {
      // Keep a short tail in case the trailer is split across chunks.
      const keep = Math.min(pending.length, 64);
      process.stdout.write(pending.slice(0, pending.length - keep));
      pending = pending.slice(pending.length - keep);
    }
  }
  process.stdout.write(pending);
  info(`remote jest exited ${exit.code} after ${(exit.ms / 1000).toFixed(1)} s; total ${elapsed()}`);
  return exit.code;
}

async function main() {
  const [command, ...rest] = process.argv.slice(2);
  if (command === 'run' && rest[0]) {
    const sep = rest.indexOf('--');
    const jestArgs = sep >= 0 ? rest.slice(sep + 1) : [];
    process.exitCode = await run(rest[0], jestArgs);
  } else if (command === 'status') {
    const state = loadState();
    console.log(JSON.stringify({ ...state, state: state.microvmId ? await microvmState(state.microvmId) : null }, null, 2));
  } else if (command === 'stop') {
    const state = loadState();
    if (state.microvmId) {
      try {
        await client.send(new TerminateMicrovmCommand({ microvmIdentifier: state.microvmId }));
      } catch (error) {
        if (!(error instanceof ResourceNotFoundException)) throw error;
      }
      info(`terminated ${state.microvmId}`);
    }
    rmSync(STATE_FILE, { force: true });
  } else {
    console.error('usage: remote-test.mjs run <workspace> [-- <jest args>] | status | stop');
    process.exitCode = 2;
  }
}

main().catch((error) => {
  console.error(`remote-test: ${error.message ?? error}`);
  process.exitCode = 1;
});
