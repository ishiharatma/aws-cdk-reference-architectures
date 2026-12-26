import * as cdk from 'aws-cdk-lib';
import * as ec2 from 'aws-cdk-lib/aws-ec2';
import * as efs from 'aws-cdk-lib/aws-efs';
import * as iam from 'aws-cdk-lib/aws-iam';
import * as lambda from 'aws-cdk-lib/aws-lambda';
import * as logs from 'aws-cdk-lib/aws-logs';
import { Construct } from 'constructs';
import { FunctionParams } from 'lib/types';

/** Props for {@link FileConsumerFunctionConstruct}. */
export interface FileConsumerFunctionConstructProps {
    readonly vpc: ec2.IVpc;
    readonly vpcSubnets: ec2.SubnetSelection;
    readonly accessPoint: efs.IAccessPoint;
    readonly functionName: string;
    readonly function: FunctionParams;
}

/**
 * Inline Python handler. Actions:
 * - `{"action": "write", "name": "a.txt", "content": "..."}` appends a line
 * - `{"action": "read", "name": "a.txt"}` returns the content
 * - `{"action": "list"}` lists the files with size, uid and gid (shows the access point's POSIX identity)
 */
const HANDLER = `
import json
import os
import re
from datetime import datetime, timezone

ROOT = os.environ["MOUNT_PATH"]
NAME = re.compile(r"^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$")
MAX_READ_BYTES = 1024 * 1024


def _path(event):
    name = str(event.get("name", ""))
    if not NAME.match(name):
        raise ValueError("name must match " + NAME.pattern)
    return os.path.join(ROOT, name)


def handler(event, context):
    action = event.get("action", "list")
    if action == "write":
        path = _path(event)
        line = "%s %s %s\\n" % (datetime.now(timezone.utc).isoformat(), context.aws_request_id, event.get("content", ""))
        with open(path, "a", encoding="utf-8") as f:
            f.write(line)
        return {"written": os.path.basename(path), "bytes": os.path.getsize(path)}
    if action == "read":
        path = _path(event)
        with open(path, "r", encoding="utf-8") as f:
            return {"name": os.path.basename(path), "content": f.read(MAX_READ_BYTES)}
    if action == "list":
        files = []
        for entry in sorted(os.scandir(ROOT), key=lambda e: e.name):
            if entry.is_file():
                st = entry.stat()
                files.append({"name": entry.name, "size": st.st_size, "uid": st.st_uid, "gid": st.st_gid})
        return {"mountPath": ROOT, "processUid": os.getuid(), "processGid": os.getgid(), "files": files}
    raise ValueError("action must be write, read or list: " + json.dumps(action))
`;

/**
 * Python Lambda function in isolated subnets that mounts the EFS access point.
 */
export class FileConsumerFunctionConstruct extends Construct {
    /** The function */
    public readonly function: lambda.IFunction;
    /** Security group of the function (egress NFS to the file system only) */
    public readonly securityGroup: ec2.ISecurityGroup;

    /** Creates the function, its role, log group and security group. */
    constructor(scope: Construct, id: string, props: FileConsumerFunctionConstructProps) {
        super(scope, id);
        const fp = props.function;
        if (!/^\/mnt\/[A-Za-z0-9._-]+$/.test(fp.mountPath)) {
            throw new Error(`function.mountPath must be /mnt/<name> (a Lambda requirement): ${fp.mountPath}`);
        }

        // No default egress: Lambda adds the NFS rule to the file system's security group by itself.
        const securityGroup = new ec2.SecurityGroup(this, 'SecurityGroup', {
            vpc: props.vpc,
            description: `${props.functionName} (egress NFS 2049 to the file system only)`,
            allowAllOutbound: false,
        });

        this.securityGroup = securityGroup;

        const role = new iam.Role(this, 'Role', {
            assumedBy: new iam.ServicePrincipal('lambda.amazonaws.com'),
            description: `Execution role of ${props.functionName}`,
            managedPolicies: [iam.ManagedPolicy.fromAwsManagedPolicyName('service-role/AWSLambdaVPCAccessExecutionRole')],
        });

        const logGroup = new logs.LogGroup(this, 'LogGroup', {
            logGroupName: `/aws/lambda/${props.functionName}`,
            retention: logs.RetentionDays.ONE_WEEK,
            removalPolicy: cdk.RemovalPolicy.DESTROY,
        });

        this.function = new lambda.Function(this, 'Function', {
            functionName: props.functionName,
            description: 'Reads and writes files on the shared EFS access point',
            runtime: lambda.Runtime.PYTHON_3_14,
            architecture: lambda.Architecture.ARM_64,
            handler: 'index.handler',
            code: lambda.Code.fromInline(HANDLER),
            memorySize: fp.memorySize,
            timeout: cdk.Duration.seconds(fp.timeoutSeconds),
            role,
            logGroup,
            vpc: props.vpc,
            vpcSubnets: props.vpcSubnets,
            securityGroups: [securityGroup],
            // Adds the ClientMount/ClientWrite permissions (scoped to the access point), the NFS security group
            // rules, and a dependency on the mount targets so the function is not created before they exist.
            filesystem: lambda.FileSystem.fromEfsAccessPoint(props.accessPoint, fp.mountPath),
            environment: { MOUNT_PATH: fp.mountPath },
        });
    }
}
