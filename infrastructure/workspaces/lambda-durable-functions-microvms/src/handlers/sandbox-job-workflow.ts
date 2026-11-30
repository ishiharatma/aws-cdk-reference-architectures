import { withDurableExecution } from '@aws/durable-execution-sdk-js';
import { DynamoDBClient } from '@aws-sdk/client-dynamodb';
import { DynamoDBDocumentClient } from '@aws-sdk/lib-dynamodb';
import { requireEnv } from '../shared/env';
import { JobsRepository } from '../shared/jobs-repository';
import { MicrovmSandbox } from '../shared/microvm-sandbox';
import type { JobInput, WorkflowResult } from '../shared/types';
import { createSandboxJobWorkflow } from '../workflow/sandbox-job-workflow';

const num = (name: string): number => Number(requireEnv(name));

const repository = new JobsRepository(
  DynamoDBDocumentClient.from(new DynamoDBClient({})),
  requireEnv('TABLE_NAME')
);

const sandbox = new MicrovmSandbox({
  imageArn: requireEnv('MICROVM_IMAGE_ARN'),
  executionRoleArn: requireEnv('MICROVM_EXECUTION_ROLE_ARN'),
  egressNetworkConnectors: requireEnv('MICROVM_EGRESS_CONNECTORS').split(','),
  logGroupName: requireEnv('MICROVM_LOG_GROUP'),
  agentPort: num('MICROVM_AGENT_PORT'),
  maximumDurationSeconds: num('MICROVM_MAX_DURATION_SECONDS'),
  maxIdleSeconds: num('MICROVM_MAX_IDLE_SECONDS'),
  suspendedSeconds: num('MICROVM_SUSPENDED_SECONDS'),
});

/** Durable function entry point. Invoke it only through the `live` alias (a published version). */
export const handler = withDurableExecution<JobInput, WorkflowResult>(
  createSandboxJobWorkflow({
    repository,
    sandbox,
    timeouts: {
      planTimeoutMinutes: num('PLAN_TIMEOUT_MINUTES'),
      approvalTimeoutMinutes: num('APPROVAL_TIMEOUT_MINUTES'),
      applyTimeoutMinutes: num('APPLY_TIMEOUT_MINUTES'),
      heartbeatIntervalSeconds: num('HEARTBEAT_INTERVAL_SECONDS'),
    },
  })
);
