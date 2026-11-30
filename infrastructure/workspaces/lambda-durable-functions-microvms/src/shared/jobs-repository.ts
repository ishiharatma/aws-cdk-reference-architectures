import { ConditionalCheckFailedException } from '@aws-sdk/client-dynamodb';
import {
  DynamoDBDocumentClient,
  GetCommand,
  PutCommand,
  UpdateCommand,
} from '@aws-sdk/lib-dynamodb';
import type {
  ApprovalDecision,
  JobInput,
  JobStatus,
  Phase,
  PhaseResult,
  SandboxState,
  TerminalStatus,
} from './types';

/** One job as stored in the table. `callbackId` is internal and never returned by the API. */
export interface JobItem extends JobInput {
  readonly status: JobStatus;
  readonly createdAt: string;
  readonly updatedAt: string;
  readonly microvmId?: string;
  readonly sandboxState?: SandboxState;
  readonly callbackId?: string;
  readonly plan?: PhaseResult;
  readonly apply?: PhaseResult;
  readonly decision?: ApprovalDecision;
  readonly reason?: string;
}

const isConditionalFailure = (error: unknown): boolean =>
  error instanceof ConditionalCheckFailedException;

/**
 * Status projection of the durable executions.
 *
 * The API reads this table instead of GetDurableExecution (30 requests per second per Region).
 * Every write is conditional or idempotent because the workflow steps that call it run at
 * least once.
 */
export class JobsRepository {
  /**
   * Bind the repository to one table.
   * @param doc DynamoDB document client
   * @param tableName jobs table name
   */
  constructor(
    private readonly doc: DynamoDBDocumentClient,
    private readonly tableName: string
  ) {}

  /** Read one job (including the internal callback ID). */
  async get(jobId: string): Promise<JobItem | undefined> {
    const res = await this.doc.send(new GetCommand({ TableName: this.tableName, Key: { jobId } }));
    return res.Item as JobItem | undefined;
  }

  /** Insert the job once; a replayed or retried step finds it already there. */
  async createIfAbsent(input: JobInput, now: string): Promise<boolean> {
    try {
      await this.doc.send(
        new PutCommand({
          TableName: this.tableName,
          Item: { ...input, status: 'SUBMITTED', createdAt: now, updatedAt: now },
          ConditionExpression: 'attribute_not_exists(jobId)',
        })
      );
      return true;
    } catch (error) {
      if (isConditionalFailure(error)) return false;
      throw error;
    }
  }

  /** The plan phase is running in a fresh MicroVM. */
  async markPlanning(jobId: string, microvmId: string, now: string): Promise<void> {
    await this.doc.send(
      new UpdateCommand({
        TableName: this.tableName,
        Key: { jobId },
        UpdateExpression:
          'SET #status = :planning, microvmId = :mvm, sandboxState = :running, updatedAt = :now',
        ConditionExpression: '#status IN (:submitted, :planning)',
        ExpressionAttributeNames: { '#status': 'status' },
        ExpressionAttributeValues: {
          ':planning': 'PLANNING',
          ':submitted': 'SUBMITTED',
          ':mvm': microvmId,
          ':running': 'RUNNING',
          ':now': now,
        },
      })
    );
  }

  /** Store the output of one phase. Overwriting with the same checkpointed result is harmless. */
  async recordPhase(jobId: string, phase: Phase, result: PhaseResult, now: string): Promise<void> {
    await this.doc.send(
      new UpdateCommand({
        TableName: this.tableName,
        Key: { jobId },
        UpdateExpression: 'SET #phase = :result, updatedAt = :now',
        ExpressionAttributeNames: { '#phase': phase },
        ExpressionAttributeValues: { ':result': result, ':now': now },
      })
    );
  }

  /** Record what the workflow did to the MicroVM. */
  async setSandboxState(jobId: string, state: SandboxState, now: string): Promise<void> {
    await this.doc.send(
      new UpdateCommand({
        TableName: this.tableName,
        Key: { jobId },
        UpdateExpression: 'SET sandboxState = :state, updatedAt = :now',
        ExpressionAttributeValues: { ':state': state, ':now': now },
      })
    );
  }

  /** Store the callback ID so the decision API can complete the waiting callback. */
  async markWaitingApproval(jobId: string, callbackId: string, now: string): Promise<void> {
    await this.doc.send(
      new UpdateCommand({
        TableName: this.tableName,
        Key: { jobId },
        UpdateExpression: 'SET #status = :waiting, callbackId = :cb, updatedAt = :now',
        ConditionExpression: '#status IN (:planning, :waiting)',
        ExpressionAttributeNames: { '#status': 'status' },
        ExpressionAttributeValues: {
          ':waiting': 'WAITING_APPROVAL',
          ':planning': 'PLANNING',
          ':cb': callbackId,
          ':now': now,
        },
      })
    );
  }

  /**
   * Claim the right to decide. Only one caller wins, so a second decision (or a double click)
   * cannot complete the callback twice with different results.
   */
  async claimDecision(
    jobId: string,
    callbackId: string,
    decision: ApprovalDecision,
    now: string
  ): Promise<boolean> {
    try {
      await this.doc.send(
        new UpdateCommand({
          TableName: this.tableName,
          Key: { jobId },
          UpdateExpression: 'SET #status = :received, decision = :decision, updatedAt = :now',
          ConditionExpression: '#status = :waiting AND callbackId = :cb',
          ExpressionAttributeNames: { '#status': 'status' },
          ExpressionAttributeValues: {
            ':received': 'DECISION_RECEIVED',
            ':waiting': 'WAITING_APPROVAL',
            ':cb': callbackId,
            ':decision': decision,
            ':now': now,
          },
        })
      );
      return true;
    } catch (error) {
      if (isConditionalFailure(error)) return false;
      throw error;
    }
  }

  /** Undo a claim when sending the callback failed, so the approver can retry. */
  async releaseDecision(jobId: string, now: string): Promise<void> {
    try {
      await this.doc.send(
        new UpdateCommand({
          TableName: this.tableName,
          Key: { jobId },
          UpdateExpression: 'SET #status = :waiting, updatedAt = :now REMOVE decision',
          ConditionExpression: '#status = :received',
          ExpressionAttributeNames: { '#status': 'status' },
          ExpressionAttributeValues: {
            ':waiting': 'WAITING_APPROVAL',
            ':received': 'DECISION_RECEIVED',
            ':now': now,
          },
        })
      );
    } catch (error) {
      // The workflow already moved on (for example, the approval timed out): nothing to release.
      if (!isConditionalFailure(error)) throw error;
    }
  }

  /** The apply phase was handed to the resumed MicroVM. */
  async markApplying(jobId: string, now: string): Promise<void> {
    await this.doc.send(
      new UpdateCommand({
        TableName: this.tableName,
        Key: { jobId },
        UpdateExpression:
          'SET #status = :applying, sandboxState = :running, updatedAt = :now REMOVE callbackId',
        ExpressionAttributeNames: { '#status': 'status' },
        ExpressionAttributeValues: { ':applying': 'APPLYING', ':running': 'RUNNING', ':now': now },
      })
    );
  }

  /** Move to a terminal status and drop the callback ID, which is useless from now on. */
  async complete(
    jobId: string,
    status: TerminalStatus,
    reason: string | undefined,
    now: string
  ): Promise<void> {
    await this.doc.send(
      new UpdateCommand({
        TableName: this.tableName,
        Key: { jobId },
        UpdateExpression:
          reason === undefined
            ? 'SET #status = :status, updatedAt = :now REMOVE callbackId'
            : 'SET #status = :status, reason = :reason, updatedAt = :now REMOVE callbackId',
        ExpressionAttributeNames: { '#status': 'status' },
        ExpressionAttributeValues: {
          ':status': status,
          ':now': now,
          ...(reason === undefined ? {} : { ':reason': reason }),
        },
      })
    );
  }
}
