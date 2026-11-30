import {
  CreateMicrovmAuthTokenCommand,
  GetMicrovmCommand,
  ResourceNotFoundException,
  ResumeMicrovmCommand,
  RunMicrovmCommand,
  SuspendMicrovmCommand,
  TerminateMicrovmCommand,
  type LambdaMicrovmsClient,
} from '@aws-sdk/client-lambda-microvms';
import { MicrovmSandbox, type MicrovmSandboxConfig } from 'src/shared/microvm-sandbox';
import type { PhaseOrder } from 'src/shared/types';

const config: MicrovmSandboxConfig = {
  imageArn: 'arn:aws:lambda:ap-northeast-1:123456789012:microvm-image:sandbox',
  executionRoleArn: 'arn:aws:iam::123456789012:role/exec',
  egressNetworkConnectors: ['arn:aws:lambda:ap-northeast-1:aws:network-connector:aws-network-connector:INTERNET_EGRESS'],
  logGroupName: '/lambda-microvms/sandbox',
  agentPort: 8080,
  maximumDurationSeconds: 5640,
  maxIdleSeconds: 720,
  suspendedSeconds: 3900,
};
const handle = { microvmId: 'mvm-1', endpoint: 'mvm-1.lambda-microvm.ap-northeast-1.on.aws' };
const order: PhaseOrder = {
  jobId: 'job-1',
  phase: 'apply',
  callbackId: 'cb-1',
  command: 'make deploy',
  timeoutSeconds: 600,
  heartbeatSeconds: 30,
};

/** A fake client that answers GetMicrovm with the queued states and records every command. */
function fakeClient(states: string[], overrides: Record<string, (input: unknown) => unknown> = {}) {
  const sent: { name: string; input: Record<string, unknown> }[] = [];
  const inputOf = (name: string): Record<string, unknown> => {
    const found = sent.find((c) => c.name === name);
    if (!found) throw new Error(`${name} was not sent`);
    return found.input;
  };
  const send = jest.fn(async (command: { constructor: { name: string }; input: Record<string, unknown> }) => {
    const name = command.constructor.name;
    sent.push({ name, input: command.input });
    if (overrides[name]) return overrides[name](command.input);
    if (name === GetMicrovmCommand.name) return { state: states.length > 1 ? states.shift() : states[0] };
    if (name === CreateMicrovmAuthTokenCommand.name) return { authToken: { 'X-aws-proxy-auth': 'tok' } };
    if (name === RunMicrovmCommand.name) return { microvmId: 'mvm-1', endpoint: handle.endpoint, state: 'PENDING' };
    return {};
  });
  return { client: { send } as unknown as LambdaMicrovmsClient, sent, inputOf };
}

const response = (status: number) => ({ ok: status < 300, status, headers: new Headers() }) as Response;

beforeEach(() => jest.useFakeTimers({ doNotFake: ['nextTick', 'setImmediate'] }));
afterEach(() => jest.useRealTimers());

/** Run a promise while advancing fake timers past every sleep. */
async function settle<T>(promise: Promise<T>): Promise<T> {
  let done = false;
  // Capture the outcome right away, so a rejection is never reported as unhandled meanwhile.
  const outcome = promise.then(
    (value) => ({ value }),
    (error: unknown) => ({ error })
  );
  void outcome.finally(() => (done = true));
  while (!done) await jest.advanceTimersByTimeAsync(2000);
  const result = await outcome;
  if ('error' in result) throw result.error;
  return result.value;
}

describe('MicrovmSandbox.start', () => {
  test('launches with the job ID as client token and the order as /run hook payload', async () => {
    const { client, inputOf } = fakeClient(['PENDING']);
    const result = await new MicrovmSandbox(config, client).start('job-1', { ...order, phase: 'plan' });

    expect(result).toEqual(handle);
    const run = inputOf(RunMicrovmCommand.name);
    expect(run).toMatchObject({
      imageIdentifier: config.imageArn,
      clientToken: 'job-1',
      maximumDurationInSeconds: 5640,
      idlePolicy: { maxIdleDurationSeconds: 720, suspendedDurationSeconds: 3900, autoResumeEnabled: false },
      logging: { cloudWatch: { logGroup: '/lambda-microvms/sandbox' } },
    });
    expect(JSON.parse(run.runHookPayload as string)).toMatchObject({ phase: 'plan', callbackId: 'cb-1' });
  });
});

describe('MicrovmSandbox.suspend', () => {
  test('is a no-op when the MicroVM is already suspended (retried step)', async () => {
    const { client, sent } = fakeClient(['SUSPENDED']);
    await new MicrovmSandbox(config, client).suspend('mvm-1');
    expect(sent.map((c) => c.name)).toEqual([GetMicrovmCommand.name]);
  });

  test('refuses to suspend a terminated MicroVM', async () => {
    const { client } = fakeClient(['TERMINATED']);
    await expect(new MicrovmSandbox(config, client).suspend('mvm-1')).rejects.toThrow('TERMINATED');
  });

  test('suspends a running MicroVM', async () => {
    const { client, sent } = fakeClient(['RUNNING']);
    await new MicrovmSandbox(config, client).suspend('mvm-1');
    expect(sent.map((c) => c.name)).toContain(SuspendMicrovmCommand.name);
  });
});

describe('MicrovmSandbox.resumeAndDispatch', () => {
  test('resumes, waits for RUNNING and retries the POST while the proxy answers 502', async () => {
    const { client, sent, inputOf } = fakeClient(['SUSPENDED', 'PENDING', 'RUNNING']);
    const fetchFn = jest
      .fn()
      .mockResolvedValueOnce(response(502))
      .mockRejectedValueOnce(new Error('ECONNRESET'))
      .mockResolvedValue(response(202));

    await settle(new MicrovmSandbox(config, client, fetchFn).resumeAndDispatch(handle, order));

    expect(sent.map((c) => c.name)).toContain(ResumeMicrovmCommand.name);
    expect(inputOf(CreateMicrovmAuthTokenCommand.name)).toMatchObject({
      microvmIdentifier: 'mvm-1',
      allowedPorts: [{ port: 8080 }],
    });
    expect(fetchFn).toHaveBeenCalledTimes(3);
    const [url, init] = fetchFn.mock.calls[0];
    expect(url).toBe(`https://${handle.endpoint}/jobs/apply`);
    expect(init.headers['x-aws-proxy-auth']).toBe('tok');
    expect(JSON.parse(init.body)).toEqual(order);
  });

  test('does not resume a MicroVM that is already running (retried step)', async () => {
    const { client, sent } = fakeClient(['RUNNING']);
    await settle(new MicrovmSandbox(config, client, jest.fn().mockResolvedValue(response(202))).resumeAndDispatch(handle, order));
    expect(sent.map((c) => c.name)).not.toContain(ResumeMicrovmCommand.name);
  });

  test('gives up at once on a non-retryable answer', async () => {
    const { client } = fakeClient(['RUNNING']);
    const fetchFn = jest.fn().mockResolvedValue(response(403));
    await expect(settle(new MicrovmSandbox(config, client, fetchFn).resumeAndDispatch(handle, order))).rejects.toThrow('HTTP 403');
    expect(fetchFn).toHaveBeenCalledTimes(1);
  });

  test('refuses a terminated MicroVM', async () => {
    const { client } = fakeClient(['TERMINATED']);
    await expect(settle(new MicrovmSandbox(config, client, jest.fn()).resumeAndDispatch(handle, order))).rejects.toThrow('TERMINATED');
  });
});

describe('MicrovmSandbox.terminate', () => {
  test('terminates a suspended MicroVM', async () => {
    const { client, sent } = fakeClient(['SUSPENDED']);
    await new MicrovmSandbox(config, client).terminate('mvm-1');
    expect(sent.map((c) => c.name)).toContain(TerminateMicrovmCommand.name);
  });

  test('treats an unknown or already terminated MicroVM as done', async () => {
    const gone = fakeClient([], {
      [GetMicrovmCommand.name]: () => {
        throw new ResourceNotFoundException({ message: 'not found', $metadata: {} });
      },
    });
    await expect(new MicrovmSandbox(config, gone.client).terminate('mvm-1')).resolves.toBeUndefined();

    const terminated = fakeClient(['TERMINATED']);
    await new MicrovmSandbox(config, terminated.client).terminate('mvm-1');
    expect(terminated.sent.map((c) => c.name)).not.toContain(TerminateMicrovmCommand.name);
  });
});
