import { DynamoDBClient } from '@aws-sdk/client-dynamodb';
import { DynamoDBDocumentClient, GetCommand, PutCommand, QueryCommand, UpdateCommand } from '@aws-sdk/lib-dynamodb';

const ddbClient = DynamoDBDocumentClient.from(new DynamoDBClient({}));
const TABLE_NAME = process.env.SESSIONS_TABLE_NAME ?? '';

/** Where a session runs: a Lambda MicroVM or an EC2 instance. */
export type Compute = 'microvm' | 'ec2';
/** Lifecycle state of a session as stored in the sessions table. */
export type SessionState = 'PENDING' | 'RUNNING' | 'SUSPENDING' | 'SUSPENDED' | 'TERMINATING' | 'TERMINATED';

/** One item of the sessions table: a code-server session and the compute behind it. */
export interface SessionRecord {
  readonly sessionId: string;
  readonly ownerId: string;
  readonly compute: Compute;
  /** MicroVM ID or EC2 instance ID, depending on `compute`. */
  readonly resourceId: string;
  /** MicroVM endpoint host. Absent for EC2, which has no inbound path. */
  readonly endpoint?: string;
  readonly state: SessionState;
  readonly createdAt: string;
  readonly updatedAt: string;
  /** SHA-256 of the token a MicroVM uses to reach its owner's saved workspace. */
  readonly workspaceTokenHash?: string;
  /** Epoch seconds. DynamoDB TTL attribute. */
  readonly expiresAt: number;
}

/** Writes (creates or replaces) a session record. */
export async function putSession(record: SessionRecord): Promise<void> {
  await ddbClient.send(new PutCommand({ TableName: TABLE_NAME, Item: record }));
}

/** Reads a session by ID regardless of owner; returns undefined when it does not exist. */
export async function getSession(sessionId: string): Promise<SessionRecord | undefined> {
  const result = await ddbClient.send(new GetCommand({ TableName: TABLE_NAME, Key: { sessionId } }));
  return result.Item as SessionRecord | undefined;
}

/**
 * Returns the session only when it belongs to `ownerId`, so another user's session looks missing.
 */
export async function getOwnedSession(sessionId: string, ownerId: string): Promise<SessionRecord | undefined> {
  const session = await getSession(sessionId);
  return session?.ownerId === ownerId ? session : undefined;
}

/** Lists every session of `ownerId` through the `ByOwner` index. */
export async function listOwnedSessions(ownerId: string): Promise<SessionRecord[]> {
  const result = await ddbClient.send(
    new QueryCommand({
      TableName: TABLE_NAME,
      IndexName: 'ByOwner',
      KeyConditionExpression: 'ownerId = :ownerId',
      ExpressionAttributeValues: { ':ownerId': ownerId },
    }),
  );
  return (result.Items ?? []) as SessionRecord[];
}

/** Sets the state of a session and refreshes `updatedAt`. */
export async function updateSessionState(sessionId: string, state: SessionState): Promise<void> {
  await ddbClient.send(
    new UpdateCommand({
      TableName: TABLE_NAME,
      Key: { sessionId },
      UpdateExpression: 'SET #state = :state, updatedAt = :updatedAt',
      ExpressionAttributeNames: { '#state': 'state' },
      ExpressionAttributeValues: { ':state': state, ':updatedAt': new Date().toISOString() },
    }),
  );
}
