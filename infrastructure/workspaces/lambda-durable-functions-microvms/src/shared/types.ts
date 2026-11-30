/** Lifecycle of a sandbox job as projected into DynamoDB. */
export type JobStatus =
  | 'SUBMITTED'
  | 'PLANNING'
  | 'WAITING_APPROVAL'
  | 'DECISION_RECEIVED'
  | 'APPLYING'
  | 'COMPLETED'
  | 'REJECTED'
  | 'EXPIRED'
  | 'FAILED';

/** Statuses after which the durable execution has ended. */
export type TerminalStatus = Extract<JobStatus, 'COMPLETED' | 'REJECTED' | 'EXPIRED' | 'FAILED'>;

/** What the MicroVM is doing, as last recorded by the workflow. */
export type SandboxState = 'RUNNING' | 'SUSPENDED' | 'TERMINATED';

/** The two commands of a job run in the same MicroVM, one before and one after approval. */
export type Phase = 'plan' | 'apply';

/** Payload of one durable execution. Keep it small: it is stored once and read on every replay. */
export interface JobInput {
  readonly jobId: string;
  /** Shell command run first; its output is what the approver reviews. */
  readonly planCommand: string;
  /** Shell command run after approval, in the same MicroVM and working directory. */
  readonly applyCommand: string;
  /** IAM principal that submitted the job (API Gateway IAM auth). */
  readonly requester: string;
}

/**
 * Work order for the in-VM agent. The plan order travels in `runHookPayload` (delivered to the
 * /run hook); the apply order is POSTed to the MicroVM endpoint after resume.
 */
export interface PhaseOrder {
  readonly jobId: string;
  readonly phase: Phase;
  /** Durable callback the agent completes with a {@link PhaseResult}. */
  readonly callbackId: string;
  readonly command: string;
  readonly timeoutSeconds: number;
  readonly heartbeatSeconds: number;
}

/** What the agent reports through SendDurableExecutionCallbackSuccess. */
export interface PhaseResult {
  readonly phase: Phase;
  /** Exit code of the command; -1 when the agent killed it at its time limit. */
  readonly exitCode: number;
  readonly timedOut: boolean;
  readonly durationMs: number;
  /** Tail of stdout and stderr combined. */
  readonly output: string;
  readonly outputTruncated: boolean;
}

/** Result the approver sends back through SendDurableExecutionCallbackSuccess. */
export interface ApprovalDecision {
  readonly approved: boolean;
  readonly approver: string;
  readonly comment?: string;
}

/** Return value of the durable execution (visible in GetDurableExecution). */
export interface WorkflowResult {
  readonly jobId: string;
  readonly status: TerminalStatus;
  /** Why a job ended FAILED or EXPIRED. */
  readonly reason?: string;
}

/** What the workflow keeps about the MicroVM it started. */
export interface SandboxHandle {
  readonly microvmId: string;
  /** Host name of the MicroVM's HTTPS endpoint. */
  readonly endpoint: string;
}

/**
 * Time the MicroVM may take to boot (or resume) and report back, on top of the command's own
 * time limit. The agent kills the command at its limit, so the callback timeout only fires
 * when the agent itself is gone.
 */
export const CALLBACK_MARGIN_SECONDS = 120;

/** Heartbeats the workflow tolerates missing before it treats the sandbox as dead. */
export const MISSED_HEARTBEATS = 3;

const EXECUTION_NAME_PREFIX = 'job-';

/**
 * Job IDs double as the durable execution name, which allows 1-64 characters of
 * `[a-zA-Z0-9-_]`. The prefix takes 4 of them.
 */
export const JOB_ID_PATTERN = /^[A-Za-z0-9_-]{1,60}$/;

/** Upper bound of each command, in characters. The whole input is checkpointed. */
export const MAX_COMMAND_LENGTH = 4000;

/** Durable execution name for a job; the idempotency key of the execution start. */
export const toExecutionName = (jobId: string): string => `${EXECUTION_NAME_PREFIX}${jobId}`;

const isObject = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

/** Parse the raw approval callback result. Throws on anything that is not a well-formed decision. */
export function parseDecision(raw: string): ApprovalDecision {
  const value: unknown = JSON.parse(raw);
  if (!isObject(value)) throw new Error('Decision must be a JSON object');
  const { approved, approver, comment } = value;
  if (typeof approved !== 'boolean' || typeof approver !== 'string' || approver.length === 0) {
    throw new Error('Decision requires boolean "approved" and non-empty "approver"');
  }
  if (comment !== undefined && typeof comment !== 'string') {
    throw new Error('"comment" must be a string');
  }
  return { approved, approver, ...(comment !== undefined ? { comment } : {}) };
}

/** Parse the raw result the agent sent. Throws when it is not a result of the expected phase. */
export function parsePhaseResult(raw: string, phase: Phase): PhaseResult {
  const value: unknown = JSON.parse(raw);
  if (!isObject(value)) throw new Error('Phase result must be a JSON object');
  const { exitCode, timedOut, durationMs, output, outputTruncated } = value;
  if (value.phase !== phase) {
    throw new Error(`Expected a ${phase} result, got ${String(value.phase)}`);
  }
  if (
    typeof exitCode !== 'number' ||
    typeof timedOut !== 'boolean' ||
    typeof durationMs !== 'number' ||
    typeof output !== 'string' ||
    typeof outputTruncated !== 'boolean'
  ) {
    throw new Error('Phase result has missing or mistyped fields');
  }
  return { phase, exitCode, timedOut, durationMs, output, outputTruncated };
}
