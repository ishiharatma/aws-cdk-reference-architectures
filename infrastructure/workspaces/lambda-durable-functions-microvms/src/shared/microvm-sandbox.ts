import {
  CreateMicrovmAuthTokenCommand,
  GetMicrovmCommand,
  LambdaMicrovmsClient,
  ResourceNotFoundException,
  ResumeMicrovmCommand,
  RunMicrovmCommand,
  SuspendMicrovmCommand,
  TerminateMicrovmCommand,
  type MicrovmState,
} from '@aws-sdk/client-lambda-microvms';
import type { PhaseOrder, SandboxHandle } from './types';

/** MicroVM operations the workflow needs. Injected so the orchestration can be tested locally. */
export interface SandboxController {
  /** Launch a MicroVM whose /run hook starts the plan phase described by `order`. */
  start(jobId: string, order: PhaseOrder): Promise<SandboxHandle>;
  /** Suspend a running MicroVM. Memory and disk are kept; compute is no longer billed. */
  suspend(microvmId: string): Promise<void>;
  /** Resume a suspended MicroVM and hand it the next phase over its HTTPS endpoint. */
  resumeAndDispatch(sandbox: SandboxHandle, order: PhaseOrder): Promise<void>;
  /** Terminate the MicroVM. A MicroVM that is already gone is not an error. */
  terminate(microvmId: string): Promise<void>;
}

/** Static settings of every sandbox MicroVM. */
export interface MicrovmSandboxConfig {
  readonly imageArn: string;
  readonly executionRoleArn: string;
  readonly egressNetworkConnectors: string[];
  readonly logGroupName: string;
  /** Port the in-VM agent listens on (also the image's hook port). */
  readonly agentPort: number;
  /** Upper bound of the MicroVM's lifetime, running and suspended time together (max 28,800). */
  readonly maximumDurationSeconds: number;
  /** Idle time after which the platform would suspend the MicroVM on its own. */
  readonly maxIdleSeconds: number;
  /** Idle-policy suspended duration. It did not end a MicroVM suspended with SuspendMicrovm. */
  readonly suspendedSeconds: number;
}

const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

/** HTTP statuses of the MicroVM proxy that mean "not reachable yet", worth retrying. */
const RETRYABLE_HTTP = new Set([502, 503, 504]);

/**
 * {@link SandboxController} backed by the Lambda MicroVMs API.
 *
 * Every method is safe to call again with the same arguments, because the workflow step that
 * calls it runs at least once.
 */
export class MicrovmSandbox implements SandboxController {
  /**
   * Bind the controller to one image and its settings.
   * @param config static MicroVM settings
   * @param client Lambda MicroVMs client
   * @param fetchFn fetch implementation (replaceable in tests)
   */
  constructor(
    private readonly config: MicrovmSandboxConfig,
    private readonly client: LambdaMicrovmsClient = new LambdaMicrovmsClient({}),
    private readonly fetchFn: typeof fetch = fetch
  ) {}

  async start(jobId: string, order: PhaseOrder): Promise<SandboxHandle> {
    const res = await this.client.send(
      new RunMicrovmCommand({
        imageIdentifier: this.config.imageArn,
        executionRoleArn: this.config.executionRoleArn,
        egressNetworkConnectors: this.config.egressNetworkConnectors,
        // The job ID makes a retried step return the MicroVM the first attempt launched.
        clientToken: jobId,
        runHookPayload: JSON.stringify(order),
        maximumDurationInSeconds: this.config.maximumDurationSeconds,
        idlePolicy: {
          maxIdleDurationSeconds: this.config.maxIdleSeconds,
          suspendedDurationSeconds: this.config.suspendedSeconds,
          // Only the workflow wakes the sandbox up; a stray request must not.
          autoResumeEnabled: false,
        },
        logging: { cloudWatch: { logGroup: this.config.logGroupName } },
      })
    );
    if (!res.microvmId || !res.endpoint) {
      throw new Error('RunMicrovm returned no microvmId or endpoint');
    }
    return { microvmId: res.microvmId, endpoint: res.endpoint };
  }

  async suspend(microvmId: string): Promise<void> {
    const state = await this.state(microvmId);
    if (state === 'SUSPENDED' || state === 'SUSPENDING') return;
    if (state !== 'RUNNING') {
      throw new Error(`Cannot suspend MicroVM ${microvmId} in state ${String(state)}`);
    }
    await this.client.send(new SuspendMicrovmCommand({ microvmIdentifier: microvmId }));
  }

  async resumeAndDispatch(sandbox: SandboxHandle, order: PhaseOrder): Promise<void> {
    await this.resume(sandbox.microvmId);
    const token = await this.client.send(
      new CreateMicrovmAuthTokenCommand({
        microvmIdentifier: sandbox.microvmId,
        expirationInMinutes: 5,
        allowedPorts: [{ port: this.config.agentPort }],
      })
    );
    const authToken = token.authToken?.['X-aws-proxy-auth'];
    if (!authToken) throw new Error('CreateMicrovmAuthToken returned no X-aws-proxy-auth token');

    const host = sandbox.endpoint.replace(/^https?:\/\//, '').replace(/\/+$/, '');
    let lastError = '';
    // The proxy can answer 502 for a few seconds after the MicroVM reports RUNNING.
    for (let attempt = 1; attempt <= 15; attempt++) {
      try {
        const res = await this.fetchFn(`https://${host}/jobs/${order.phase}`, {
          method: 'POST',
          headers: { 'content-type': 'application/json', 'x-aws-proxy-auth': authToken },
          body: JSON.stringify(order),
          signal: AbortSignal.timeout(10_000),
        });
        if (res.ok) return;
        lastError = `HTTP ${res.status} ${res.headers.get('x-aws-proxy-error') ?? ''}`.trim();
        if (!RETRYABLE_HTTP.has(res.status)) break;
      } catch (error) {
        lastError = String(error);
      }
      await sleep(2000);
    }
    throw new Error(`Dispatching the ${order.phase} phase failed: ${lastError}`);
  }

  async terminate(microvmId: string): Promise<void> {
    try {
      const state = await this.state(microvmId);
      if (state === 'TERMINATED' || state === 'TERMINATING') return;
      await this.client.send(new TerminateMicrovmCommand({ microvmIdentifier: microvmId }));
    } catch (error) {
      if (error instanceof ResourceNotFoundException) return;
      throw error;
    }
  }

  /** Resume (if needed) and wait until the MicroVM is RUNNING. */
  private async resume(microvmId: string): Promise<void> {
    let state = await this.state(microvmId);
    // A suspend that is still in progress has to finish before the MicroVM can resume.
    for (let i = 0; state === 'SUSPENDING' && i < 30; i++) {
      await sleep(2000);
      state = await this.state(microvmId);
    }
    if (state === 'SUSPENDED') {
      await this.client.send(new ResumeMicrovmCommand({ microvmIdentifier: microvmId }));
    } else if (state !== 'RUNNING' && state !== 'PENDING') {
      throw new Error(`Cannot resume MicroVM ${microvmId} in state ${String(state)}`);
    }
    for (let i = 0; i < 30; i++) {
      if ((await this.state(microvmId)) === 'RUNNING') return;
      await sleep(2000);
    }
    throw new Error(`MicroVM ${microvmId} did not reach RUNNING after resume`);
  }

  /** Current state of the MicroVM as Lambda MicroVMs reports it. */
  private async state(microvmId: string): Promise<MicrovmState | undefined> {
    const res = await this.client.send(new GetMicrovmCommand({ microvmIdentifier: microvmId }));
    return res.state;
  }
}
