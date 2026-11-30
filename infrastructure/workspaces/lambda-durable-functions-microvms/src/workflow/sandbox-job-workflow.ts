import {
  CallbackError,
  CallbackTimeoutError,
  createRetryStrategy,
  type DurableContext,
} from '@aws/durable-execution-sdk-js';
import type { JobsRepository } from '../shared/jobs-repository';
import type { SandboxController } from '../shared/microvm-sandbox';
import {
  CALLBACK_MARGIN_SECONDS,
  MISSED_HEARTBEATS,
  parseDecision,
  parsePhaseResult,
  type JobInput,
  type Phase,
  type PhaseOrder,
  type PhaseResult,
  type SandboxHandle,
  type TerminalStatus,
  type WorkflowResult,
} from '../shared/types';

/** Timing of one job, in the units the parameters use. */
export interface JobTimeouts {
  readonly planTimeoutMinutes: number;
  readonly approvalTimeoutMinutes: number;
  readonly applyTimeoutMinutes: number;
  readonly heartbeatIntervalSeconds: number;
}

/** Side effects the workflow needs. Injected so the orchestration can be tested locally. */
export interface WorkflowDeps {
  readonly repository: Pick<
    JobsRepository,
    | 'createIfAbsent'
    | 'markPlanning'
    | 'recordPhase'
    | 'setSandboxState'
    | 'markWaitingApproval'
    | 'markApplying'
    | 'complete'
  >;
  readonly sandbox: SandboxController;
  readonly timeouts: JobTimeouts;
}

const sandboxRetry = createRetryStrategy({
  maxAttempts: 3,
  initialDelay: { seconds: 5 },
  backoffRate: 2,
});

/**
 * One sandbox job as one durable execution.
 *
 *   register-job
 *   plan-result (callback created first, so its ID can travel in the /run hook payload)
 *   start-sandbox      RunMicrovm; the in-VM agent runs the plan command and calls back
 *   record-plan        exit code != 0 -> FAILED
 *   suspend-sandbox    SuspendMicrovm: memory and /workspace are kept, compute is not billed
 *   wait-for-approval  callback, no compute on either side while waiting
 *     rejected / timed out -> REJECTED / EXPIRED
 *   apply-result (callback)
 *   dispatch-apply     ResumeMicrovm + POST /jobs/apply to the MicroVM endpoint
 *   record-apply       COMPLETED or FAILED
 *   terminate-sandbox  always, once a MicroVM exists (try/finally)
 *
 * Replay rules followed here:
 * - Everything non-deterministic (clock, I/O, MicroVM API) runs inside a step or a submitter.
 * - Step names are part of the checkpoint contract; the function is always invoked through a
 *   published version, so in-flight executions keep the names they started with.
 */
export function createSandboxJobWorkflow(deps: WorkflowDeps) {
  const { timeouts } = deps;
  const callbackConfig = (commandMinutes: number) => ({
    timeout: { seconds: commandMinutes * 60 + CALLBACK_MARGIN_SECONDS },
    heartbeatTimeout: { seconds: timeouts.heartbeatIntervalSeconds * MISSED_HEARTBEATS },
  });
  const orderFor = (input: JobInput, phase: Phase, callbackId: string): PhaseOrder => ({
    jobId: input.jobId,
    phase,
    callbackId,
    command: phase === 'plan' ? input.planCommand : input.applyCommand,
    timeoutSeconds:
      (phase === 'plan' ? timeouts.planTimeoutMinutes : timeouts.applyTimeoutMinutes) * 60,
    heartbeatSeconds: timeouts.heartbeatIntervalSeconds,
  });

  return async (input: JobInput, context: DurableContext): Promise<WorkflowResult> => {
    const { jobId } = input;
    const now = (): string => new Date().toISOString();

    const finish = async (status: TerminalStatus, reason?: string): Promise<WorkflowResult> => {
      await context.step(`mark-${status.toLowerCase()}`, async () => {
        await deps.repository.complete(jobId, status, reason, now());
      });
      return { jobId, status, ...(reason === undefined ? {} : { reason }) };
    };

    /** Wait for the agent's result; a dead or silent sandbox becomes a failure reason. */
    const awaitPhase = async (
      phase: Phase,
      result: PromiseLike<string>
    ): Promise<PhaseResult | { failure: string }> => {
      try {
        return parsePhaseResult(await result, phase);
      } catch (error) {
        if (error instanceof CallbackTimeoutError) {
          return { failure: `${phase.toUpperCase()}_NO_RESPONSE` };
        }
        if (error instanceof CallbackError) {
          return { failure: `${phase.toUpperCase()}_AGENT_ERROR` };
        }
        throw error;
      }
    };

    await context.step('register-job', async () => {
      await deps.repository.createIfAbsent(input, now());
    });

    let sandbox: SandboxHandle | undefined;
    try {
      // ---- Plan: a fresh MicroVM runs the plan command -------------------------------
      const [planResult, planCallbackId] = await context.createCallback<string>(
        'plan-result',
        callbackConfig(timeouts.planTimeoutMinutes)
      );
      sandbox = await context.step(
        'start-sandbox',
        async () => deps.sandbox.start(jobId, orderFor(input, 'plan', planCallbackId)),
        { retryStrategy: sandboxRetry }
      );
      const started = sandbox;
      await context.step('mark-planning', async () => {
        await deps.repository.markPlanning(jobId, started.microvmId, now());
      });

      const plan = await awaitPhase('plan', planResult);
      if ('failure' in plan) return await finish('FAILED', plan.failure);
      await context.step('record-plan', async () => {
        await deps.repository.recordPhase(jobId, 'plan', plan, now());
      });
      if (plan.exitCode !== 0) return await finish('FAILED', 'PLAN_COMMAND_FAILED');

      // ---- Approval: the MicroVM is suspended while a person decides -----------------
      await context.step(
        'suspend-sandbox',
        async () => {
          await deps.sandbox.suspend(started.microvmId);
          await deps.repository.setSandboxState(jobId, 'SUSPENDED', now());
        },
        { retryStrategy: sandboxRetry }
      );

      let rawDecision: string;
      try {
        rawDecision = await context.waitForCallback<string>(
          'wait-for-approval',
          async (callbackId) => {
            // The submitter can run more than once, so the update is idempotent.
            await deps.repository.markWaitingApproval(jobId, callbackId, now());
          },
          { timeout: { minutes: timeouts.approvalTimeoutMinutes } }
        );
      } catch (error) {
        if (error instanceof CallbackTimeoutError) return await finish('EXPIRED');
        throw error;
      }
      // Pure function of the checkpointed callback result, so it is safe outside a step.
      if (!parseDecision(rawDecision).approved) return await finish('REJECTED');

      // ---- Apply: the same MicroVM resumes with the plan's files still in place ---------
      const [applyResult, applyCallbackId] = await context.createCallback<string>(
        'apply-result',
        callbackConfig(timeouts.applyTimeoutMinutes)
      );
      await context.step(
        'dispatch-apply',
        async () => {
          await deps.sandbox.resumeAndDispatch(started, orderFor(input, 'apply', applyCallbackId));
          await deps.repository.markApplying(jobId, now());
        },
        { retryStrategy: sandboxRetry }
      );

      const apply = await awaitPhase('apply', applyResult);
      if ('failure' in apply) return await finish('FAILED', apply.failure);
      await context.step('record-apply', async () => {
        await deps.repository.recordPhase(jobId, 'apply', apply, now());
      });
      return apply.exitCode === 0
        ? await finish('COMPLETED')
        : await finish('FAILED', 'APPLY_COMMAND_FAILED');
    } catch (error) {
      // A step that exhausted its retries, or a malformed callback result. Keep the projection
      // truthful; the execution still ends FAILED and the EventBridge rule raises the alert.
      await context.step('mark-workflow-error', async () => {
        await deps.repository.complete(jobId, 'FAILED', 'WORKFLOW_ERROR', now());
      });
      throw error;
    } finally {
      // Compensation. A wait suspends the function with a promise that never settles, so this
      // block runs only when the workflow really leaves the try block, never during a wait.
      // StopDurableExecution skips it; maximumDurationInSeconds still ends the MicroVM then.
      const toTerminate = sandbox;
      if (toTerminate) {
        await context.step(
          'terminate-sandbox',
          async () => {
            await deps.sandbox.terminate(toTerminate.microvmId);
            await deps.repository.setSandboxState(jobId, 'TERMINATED', now());
          },
          { retryStrategy: sandboxRetry }
        );
      }
    }
  };
}
