import * as cdk from 'aws-cdk-lib';
import * as kms from 'aws-cdk-lib/aws-kms';
import { Construct } from 'constructs';

/** Props for {@link DrKeyStack}. */
export interface DrKeyStackProps extends cdk.StackProps {
    readonly project: string;
    readonly environment: string;
}

/**
 * DR Region: the customer managed key that encrypts the replicated automated backups.
 *
 * A KMS key belongs to one Region, so the replicated backups need a key in the DR Region. It is kept
 * when the stack is deleted, because deleting it would make every replicated backup unreadable.
 */
export class DrKeyStack extends cdk.Stack {
    /** Key that encrypts the replicated backups */
    public readonly replicationKey: kms.IKey;

    /** Creates the key. */
    constructor(scope: Construct, id: string, props: DrKeyStackProps) {
        super(scope, id, props);
        this.replicationKey = new kms.Key(this, 'ReplicationKey', {
            alias: `alias/${props.project}-${props.environment}-rds-backup-replication`,
            description: 'Encrypts the RDS automated backups replicated from the primary Region',
            enableKeyRotation: true,
            removalPolicy: cdk.RemovalPolicy.RETAIN,
        });
        new cdk.CfnOutput(this, 'ReplicationKeyArn', { value: this.replicationKey.keyArn });
    }
}
