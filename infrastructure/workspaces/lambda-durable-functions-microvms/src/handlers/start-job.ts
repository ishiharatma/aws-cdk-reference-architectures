import { randomUUID } from 'crypto';
import { DynamoDBClient } from '@aws-sdk/client-dynamodb';
import { InvokeCommand, LambdaClient } from '@aws-sdk/client-lambda';
import { DynamoDBDocumentClient } from '@aws-sdk/lib-dynamodb';
import type { APIGatewayProxyEvent, APIGatewayProxyResult } from 'aws-lambda';
import { requireEnv } from '../shared/env';
import { callerId, header, json, parseBody } from '../shared/http';
import { JobsRepository } from '../shared/jobs-repository';
import { JOB_ID_PATTERN, MAX_COMMAND_LENGTH, toExecutionName, type JobInput } from '../shared/types';

const lambda = new LambdaClient({});
/** Qualified ARN of the `live` alias. Durable functions reject unqualified ARNs. */
const workflowFunctionArn = requireEnv('WORKFLOW_FUNCTION_ARN');
const repository = new JobsRepository(
  DynamoDBDocumentClient.from(new DynamoDBClient({})),
  requireEnv('TABLE_NAME')
);

const isCommand = (value: unknown): value is string =>
  typeof value === 'string' && value.trim().length > 0 && value.length <= MAX_COMMAND_LENGTH;

/**
 * POST /jobs — start one durable execution per job.
 *
 * Asynchronous invoke: a synchronous one would cap the execution at 15 minutes. The job ID
 * becomes the durable execution name, so a client retry with the same `Idempotency-Key` and
 * body attaches to the existing execution instead of starting a second one (and a second
 * MicroVM). A reused key with a different body is rejected here, before invoking, because an
 * asynchronous invoke would accept it and send the event to the DLQ later.
 */
export const handler = async (event: APIGatewayProxyEvent): Promise<APIGatewayProxyResult> => {
  const body = parseBody(event);
  if (!isCommand(body?.planCommand) || !isCommand(body?.applyCommand)) {
    return json(400, {
      message: `"planCommand" and "applyCommand" must be non-empty strings of up to ${MAX_COMMAND_LENGTH} characters`,
    });
  }

  const idempotencyKey = header(event, 'Idempotency-Key');
  if (idempotencyKey !== undefined && !JOB_ID_PATTERN.test(idempotencyKey)) {
    return json(400, { message: 'Idempotency-Key must be 1-60 characters of [A-Za-z0-9_-]' });
  }
  const jobId = idempotencyKey ?? randomUUID();

  // No timestamps in the payload: the execution-name idempotency check compares payloads.
  const input: JobInput = {
    jobId,
    planCommand: body.planCommand,
    applyCommand: body.applyCommand,
    requester: callerId(event),
  };

  const existing = idempotencyKey !== undefined ? await repository.get(jobId) : undefined;
  if (existing) {
    const sameJob =
      existing.planCommand === input.planCommand &&
      existing.applyCommand === input.applyCommand &&
      existing.requester === input.requester;
    if (!sameJob) {
      return json(409, { message: 'This Idempotency-Key was already used with a different job', jobId });
    }
    return json(200, { jobId, status: existing.status });
  }

  const res = await lambda.send(
    new InvokeCommand({
      FunctionName: workflowFunctionArn,
      InvocationType: 'Event',
      DurableExecutionName: toExecutionName(jobId),
      Payload: Buffer.from(JSON.stringify(input)),
    })
  );
  return json(202, {
    jobId,
    status: 'SUBMITTED',
    durableExecutionArn: res.DurableExecutionArn ?? null,
  });
};
