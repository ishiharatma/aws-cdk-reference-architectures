import {
  CallbackTimeoutError,
  withDurableExecution,
  type DurableContext,
} from '@aws/durable-execution-sdk-js';
import {
  LocalDurableTestRunner,
  WaitingOperationStatus,
} from '@aws/durable-execution-sdk-js-testing';
import type { SandboxController } from 'src/shared/microvm-sandbox';
import type { JobInput, PhaseOrder, PhaseResult } from 'src/shared/types';
import { createSandboxJobWorkflow, type WorkflowDeps } from 'src/workflow/sandbox-job-workflow';

const input: JobInput = {
  jobId: 'job-001',
  planCommand: 'echo plan > plan.txt',
  applyCommand: 'cat plan.txt',
  requester: 'arn:aws:iam::123456789012:user/alice',
};
const sandboxHandle = { microvmId: 'mvm-001', endpoint: 'mvm-001.lambda-microvm.ap-northeast-1.on.aws' };

const phaseResult = (phase: 'plan' | 'apply', exitCode = 0): string =>
  JSON.stringify({
    phase,
    exitCode,
    timedOut: false,
    durationMs: 1200,
    output: `${phase} output`,
    outputTruncated: false,
  } satisfies PhaseResult);

const approve = JSON.stringify({ approved: true, approver: 'arn:aws:iam::123456789012:user/bob' });
const reject = JSON.stringify({ approved: false, approver: 'arn:aws:iam::123456789012:user/bob' });

/** Workflow dependencies backed by jest mocks. */
function makeDeps(sandboxOverrides: Partial<SandboxController> = {}) {
  const repository = {
    createIfAbsent: jest.fn().mockResolvedValue(true),
    markPlanning: jest.fn().mockResolvedValue(undefined),
    recordPhase: jest.fn().mockResolvedValue(undefined),
    setSandboxState: jest.fn().mockResolvedValue(undefined),
    markWaitingApproval: jest.fn().mockResolvedValue(undefined),
    markApplying: jest.fn().mockResolvedValue(undefined),
    complete: jest.fn().mockResolvedValue(undefined),
  };
  const sandbox = {
    start: jest.fn().mockResolvedValue(sandboxHandle),
    suspend: jest.fn().mockResolvedValue(undefined),
    resumeAndDispatch: jest.fn().mockResolvedValue(undefined),
    terminate: jest.fn().mockResolvedValue(undefined),
    ...sandboxOverrides,
  };
  const deps: WorkflowDeps = {
    repository,
    sandbox,
    timeouts: {
      planTimeoutMinutes: 10,
      approvalTimeoutMinutes: 60,
      applyTimeoutMinutes: 10,
      heartbeatIntervalSeconds: 30,
    },
  };
  return { deps, repository, sandbox };
}

/**
 * Runs the real orchestration code on the local durable backend. `skipTime` turns retry
 * back-offs into instant transitions. The tests play the in-VM agent (plan-result /
 * apply-result callbacks) and the approver (wait-for-approval).
 */
describe('sandbox job workflow (LocalDurableTestRunner)', () => {
  beforeAll(() => LocalDurableTestRunner.setupTestEnvironment({ skipTime: true }));
  afterAll(() => LocalDurableTestRunner.teardownTestEnvironment());

  const runnerFor = (deps: WorkflowDeps) =>
    new LocalDurableTestRunner({
      handlerFunction: withDurableExecution(createSandboxJobWorkflow(deps)),
    });

  const agentReports = async (
    runner: LocalDurableTestRunner<unknown>,
    name: 'plan-result' | 'apply-result',
    result: string
  ) => {
    const op = runner.getOperation(name);
    await op.waitForData(WaitingOperationStatus.STARTED);
    await op.sendCallbackSuccess(result);
  };

  const approverDecides = async (runner: LocalDurableTestRunner<unknown>, decision: string) => {
    const op = runner.getOperation('wait-for-approval');
    await op.waitForData(WaitingOperationStatus.SUBMITTED);
    await op.sendCallbackSuccess(decision);
  };

  test('approved: plan, suspend, resume, apply, terminate', async () => {
    const { deps, repository, sandbox } = makeDeps();
    const runner = runnerFor(deps);

    const execution = runner.run({ payload: input });
    await agentReports(runner, 'plan-result', phaseResult('plan'));
    await approverDecides(runner, approve);
    await agentReports(runner, 'apply-result', phaseResult('apply'));
    const result = await execution;

    expect(result.getStatus()).toBe('SUCCEEDED');
    expect(result.getResult()).toEqual({ jobId: 'job-001', status: 'COMPLETED' });

    // The plan order travels in the /run hook payload with the plan callback's ID.
    const planOrder = (sandbox.start as jest.Mock).mock.calls[0][1] as PhaseOrder;
    expect(sandbox.start).toHaveBeenCalledWith('job-001', expect.any(Object));
    expect(planOrder).toMatchObject({
      jobId: 'job-001',
      phase: 'plan',
      command: 'echo plan > plan.txt',
      timeoutSeconds: 600,
      heartbeatSeconds: 30,
    });
    const applyOrder = (sandbox.resumeAndDispatch as jest.Mock).mock.calls[0][1] as PhaseOrder;
    expect((sandbox.resumeAndDispatch as jest.Mock).mock.calls[0][0]).toEqual(sandboxHandle);
    expect(applyOrder).toMatchObject({ phase: 'apply', command: 'cat plan.txt' });
    expect(applyOrder.callbackId).not.toBe(planOrder.callbackId);

    expect(sandbox.suspend).toHaveBeenCalledWith('mvm-001');
    expect(sandbox.terminate).toHaveBeenCalledTimes(1);
    expect(sandbox.terminate).toHaveBeenCalledWith('mvm-001');
    expect(repository.recordPhase).toHaveBeenCalledWith('job-001', 'plan', expect.objectContaining({ exitCode: 0 }), expect.any(String));
    expect(repository.recordPhase).toHaveBeenCalledWith('job-001', 'apply', expect.objectContaining({ exitCode: 0 }), expect.any(String));
    expect(repository.complete).toHaveBeenCalledWith('job-001', 'COMPLETED', undefined, expect.any(String));
    expect(repository.setSandboxState).toHaveBeenLastCalledWith('job-001', 'TERMINATED', expect.any(String));
  });

  test('replay does not launch a second MicroVM', async () => {
    const { deps, sandbox } = makeDeps();
    const runner = runnerFor(deps);

    const execution = runner.run({ payload: input });
    await agentReports(runner, 'plan-result', phaseResult('plan'));
    await approverDecides(runner, approve);
    await agentReports(runner, 'apply-result', phaseResult('apply'));
    const result = await execution;

    // The handler was replayed after a callback, yet each MicroVM call ran once.
    expect(result.getInvocations().length).toBeGreaterThanOrEqual(2);
    expect(sandbox.start).toHaveBeenCalledTimes(1);
    expect(sandbox.suspend).toHaveBeenCalledTimes(1);
    expect(sandbox.resumeAndDispatch).toHaveBeenCalledTimes(1);
  });

  test('rejected: the suspended MicroVM is terminated without resuming', async () => {
    const { deps, repository, sandbox } = makeDeps();
    const runner = runnerFor(deps);

    const execution = runner.run({ payload: input });
    await agentReports(runner, 'plan-result', phaseResult('plan'));
    await approverDecides(runner, reject);
    const result = await execution;

    expect(result.getResult()).toEqual({ jobId: 'job-001', status: 'REJECTED' });
    expect(sandbox.resumeAndDispatch).not.toHaveBeenCalled();
    expect(sandbox.terminate).toHaveBeenCalledWith('mvm-001');
    expect(repository.complete).toHaveBeenCalledWith('job-001', 'REJECTED', undefined, expect.any(String));
  });

  test('plan command fails: no approval is requested', async () => {
    const { deps, repository, sandbox } = makeDeps();
    const runner = runnerFor(deps);

    const execution = runner.run({ payload: input });
    await agentReports(runner, 'plan-result', phaseResult('plan', 2));
    const result = await execution;

    expect(result.getResult()).toEqual({
      jobId: 'job-001',
      status: 'FAILED',
      reason: 'PLAN_COMMAND_FAILED',
    });
    expect(sandbox.suspend).not.toHaveBeenCalled();
    expect(repository.markWaitingApproval).not.toHaveBeenCalled();
    expect(sandbox.terminate).toHaveBeenCalledWith('mvm-001');
  });

  test('apply command fails: FAILED with the apply output recorded', async () => {
    const { deps, repository } = makeDeps();
    const runner = runnerFor(deps);

    const execution = runner.run({ payload: input });
    await agentReports(runner, 'plan-result', phaseResult('plan'));
    await approverDecides(runner, approve);
    await agentReports(runner, 'apply-result', phaseResult('apply', 1));
    const result = await execution;

    expect(result.getResult()).toEqual({
      jobId: 'job-001',
      status: 'FAILED',
      reason: 'APPLY_COMMAND_FAILED',
    });
    expect(repository.recordPhase).toHaveBeenCalledWith('job-001', 'apply', expect.objectContaining({ exitCode: 1 }), expect.any(String));
  });

  test('agent reports a failure: FAILED and the MicroVM is terminated', async () => {
    const { deps, sandbox } = makeDeps();
    const runner = runnerFor(deps);

    const execution = runner.run({ payload: input });
    const plan = runner.getOperation('plan-result');
    await plan.waitForData(WaitingOperationStatus.STARTED);
    await plan.sendCallbackFailure({ ErrorType: 'SpawnError', ErrorMessage: 'spawn EACCES' });
    const result = await execution;

    expect(result.getResult()).toEqual({
      jobId: 'job-001',
      status: 'FAILED',
      reason: 'PLAN_AGENT_ERROR',
    });
    expect(sandbox.terminate).toHaveBeenCalledWith('mvm-001');
  });

  test('transient MicroVM API error: the step retries and the job still completes', async () => {
    const start = jest
      .fn()
      .mockRejectedValueOnce(new Error('ThrottlingException'))
      .mockResolvedValue(sandboxHandle);
    const { deps } = makeDeps({ start });
    const runner = runnerFor(deps);

    const execution = runner.run({ payload: input });
    await agentReports(runner, 'plan-result', phaseResult('plan'));
    await approverDecides(runner, approve);
    await agentReports(runner, 'apply-result', phaseResult('apply'));
    const result = await execution;

    expect(result.getStatus()).toBe('SUCCEEDED');
    expect(start).toHaveBeenCalledTimes(2);
    expect(runner.getOperation('start-sandbox').getStepDetails()?.attempt).toBe(2);
  });

  test('MicroVM never starts: FAILED projection, nothing to terminate', async () => {
    const start = jest.fn().mockRejectedValue(new Error('ServiceQuotaExceededException'));
    const { deps, repository, sandbox } = makeDeps({ start });
    const runner = runnerFor(deps);

    const result = await runner.run({ payload: input });

    expect(result.getStatus()).toBe('FAILED');
    expect(start).toHaveBeenCalledTimes(3);
    expect(repository.complete).toHaveBeenCalledWith('job-001', 'FAILED', 'WORKFLOW_ERROR', expect.any(String));
    expect(sandbox.terminate).not.toHaveBeenCalled();
  });

  test('malformed agent result: FAILED, and the MicroVM is still terminated', async () => {
    const { deps, repository, sandbox } = makeDeps();
    const runner = runnerFor(deps);

    const execution = runner.run({ payload: input });
    await agentReports(runner, 'plan-result', JSON.stringify({ phase: 'apply' }));
    const result = await execution;

    expect(result.getStatus()).toBe('FAILED');
    expect(repository.complete).toHaveBeenCalledWith('job-001', 'FAILED', 'WORKFLOW_ERROR', expect.any(String));
    expect(sandbox.terminate).toHaveBeenCalledWith('mvm-001');
  });
});

/**
 * The local runner (testing SDK 1.3.x) does not fire callback or heartbeat timeouts, so those
 * branches run on a stub context that rejects with CallbackTimeoutError, as the SDK does.
 */
describe('sandbox job workflow timeout branches (stub context)', () => {
  const timeout = () => Promise.reject(new CallbackTimeoutError('Callback timed out'));
  const ok = (value: string) => Promise.resolve(value);

  const stubContext = (plan: () => Promise<string>, approval: () => Promise<string>) =>
    ({
      step: (_name: string, fn: () => Promise<unknown>) => fn(),
      createCallback: (name: string) =>
        Promise.resolve([name === 'plan-result' ? plan() : ok(phaseResult('apply')), `cb-${name}`]),
      waitForCallback: approval,
    }) as unknown as DurableContext;

  test('agent goes silent (heartbeat or callback timeout): FAILED with PLAN_NO_RESPONSE', async () => {
    const { deps, sandbox } = makeDeps();
    const result = await createSandboxJobWorkflow(deps)(input, stubContext(timeout, () => ok(approve)));

    expect(result).toEqual({ jobId: 'job-001', status: 'FAILED', reason: 'PLAN_NO_RESPONSE' });
    expect(sandbox.terminate).toHaveBeenCalledWith('mvm-001');
  });

  test('no decision before the approval timeout: EXPIRED, MicroVM terminated while suspended', async () => {
    const { deps, repository, sandbox } = makeDeps();
    const result = await createSandboxJobWorkflow(deps)(
      input,
      stubContext(() => ok(phaseResult('plan')), timeout)
    );

    expect(result).toEqual({ jobId: 'job-001', status: 'EXPIRED' });
    expect(sandbox.suspend).toHaveBeenCalled();
    expect(sandbox.resumeAndDispatch).not.toHaveBeenCalled();
    expect(sandbox.terminate).toHaveBeenCalledWith('mvm-001');
    expect(repository.complete).toHaveBeenCalledWith('job-001', 'EXPIRED', undefined, expect.any(String));
  });
});
