import { DynamoDBClient } from '@aws-sdk/client-dynamodb';
import { LambdaClient, SendDurableExecutionCallbackSuccessCommand } from '@aws-sdk/client-lambda';
import { DynamoDBDocumentClient } from '@aws-sdk/lib-dynamodb';
import type { APIGatewayProxyEvent, APIGatewayProxyResult } from 'aws-lambda';
import { requireEnv } from '../shared/env';
import { callerId, json, parseBody } from '../shared/http';
import { JobsRepository } from '../shared/jobs-repository';
import { JOB_ID_PATTERN, type ApprovalDecision } from '../shared/types';

const lambda = new LambdaClient({});
const repository = new JobsRepository(
  DynamoDBDocumentClient.from(new DynamoDBClient({})),
  requireEnv('TABLE_NAME')
);

/**
 * POST /jobs/{jobId}/decision — resume the waiting execution.
 *
 * Approvers address jobs by ID; the callback ID stays server-side. The DynamoDB claim
 * makes the decision single-shot before the callback is sent.
 */
export const handler = async (event: APIGatewayProxyEvent): Promise<APIGatewayProxyResult> => {
  const jobId = event.pathParameters?.jobId ?? '';
  if (!JOB_ID_PATTERN.test(jobId)) {
    return json(400, { message: 'Invalid job ID' });
  }
  const body = parseBody(event);
  if (typeof body?.approved !== 'boolean') {
    return json(400, { message: '"approved" must be a boolean' });
  }
  if (
    body.comment !== undefined &&
    (typeof body.comment !== 'string' || body.comment.length > 1000)
  ) {
    return json(400, { message: '"comment" must be a string of up to 1000 characters' });
  }

  const item = await repository.get(jobId);
  if (!item) return json(404, { message: 'Job not found', jobId });
  if (item.status !== 'WAITING_APPROVAL' || !item.callbackId) {
    return json(409, { message: `Job is ${item.status}, not waiting for approval`, jobId });
  }

  const approver = callerId(event);
  // Separation of duties: the requester cannot approve their own job.
  if (approver === item.requester) {
    return json(403, { message: 'The requester cannot approve their own job', jobId });
  }

  const decision: ApprovalDecision = {
    approved: body.approved,
    approver,
    ...(typeof body.comment === 'string' ? { comment: body.comment } : {}),
  };
  if (
    !(await repository.claimDecision(
      jobId,
      item.callbackId,
      decision,
      new Date().toISOString()
    ))
  ) {
    return json(409, { message: 'A decision was already submitted', jobId });
  }

  try {
    await lambda.send(
      new SendDurableExecutionCallbackSuccessCommand({
        CallbackId: item.callbackId,
        Result: Buffer.from(JSON.stringify(decision)),
      })
    );
  } catch (error) {
    // Typically the callback already timed out. Release the claim so the state stays truthful.
    await repository.releaseDecision(jobId, new Date().toISOString());
    console.error(
      JSON.stringify({
        message: 'SendDurableExecutionCallbackSuccess failed',
        jobId,
        error: String(error),
      })
    );
    return json(409, { message: 'The job can no longer be decided', jobId });
  }

  return json(202, { jobId, status: 'DECISION_RECEIVED', approved: decision.approved });
};
