import { DynamoDBClient } from '@aws-sdk/client-dynamodb';
import { DynamoDBDocumentClient } from '@aws-sdk/lib-dynamodb';
import type { APIGatewayProxyEvent, APIGatewayProxyResult } from 'aws-lambda';
import { requireEnv } from '../shared/env';
import { json } from '../shared/http';
import { JobsRepository } from '../shared/jobs-repository';
import { JOB_ID_PATTERN } from '../shared/types';

const repository = new JobsRepository(
  DynamoDBDocumentClient.from(new DynamoDBClient({})),
  requireEnv('TABLE_NAME')
);

/** GET /jobs/{jobId} — status, MicroVM state and phase outputs from the DynamoDB projection. */
export const handler = async (event: APIGatewayProxyEvent): Promise<APIGatewayProxyResult> => {
  const jobId = event.pathParameters?.jobId ?? '';
  if (!JOB_ID_PATTERN.test(jobId)) {
    return json(400, { message: 'Invalid job ID' });
  }
  const item = await repository.get(jobId);
  if (!item) {
    // Also returned briefly right after POST, before the first step has written the item.
    return json(404, { message: 'Job not found', jobId });
  }
  const { callbackId: _callbackId, ...publicView } = item;
  return json(200, publicView);
};
