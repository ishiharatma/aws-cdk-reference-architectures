import * as fs from 'fs';
import * as path from 'path';
import * as cdk from 'aws-cdk-lib';
import * as iam from 'aws-cdk-lib/aws-iam';
import * as lambda from 'aws-cdk-lib/aws-lambda';
import * as logs from 'aws-cdk-lib/aws-logs';
import * as s3assets from 'aws-cdk-lib/aws-s3-assets';
import { Construct } from 'constructs';
import { Environment } from '@common/parameters/environments';
import { EnvParams } from 'parameters/environments';

/** Properties for {@link LambdaMicrovmsRemoteTestRunnerStack}. */
export interface LambdaMicrovmsRemoteTestRunnerStackProps extends cdk.StackProps {
  readonly project: string;
  readonly environment: Environment;
  readonly isAutoDeleteObject: boolean;
  readonly params: EnvParams;
  /**
   * The `infrastructure/` directory whose manifests are baked into the image.
   * @default the directory three levels above this workspace's lib/stacks
   */
  readonly repositoryRoot?: string;
}

/** Port of the in-VM agent: lifecycle hooks, /sync and /run. */
export const AGENT_PORT = 8080;

/** Hard upper bound of `RunMicrovm.maximumDurationInSeconds` (8 hours). */
export const MICROVM_MAX_LIFETIME_HOURS = 8;

/**
 * The files `npm ci` needs: the root manifest, the lock file and every workspace's package.json.
 * Sources are not part of the image; the client sends them with each run.
 */
export function listManifests(repositoryRoot: string): string[] {
  const files = ['package.json', 'package-lock.json'];
  const workspacesDir = path.join(repositoryRoot, 'workspaces');
  for (const name of fs.readdirSync(workspacesDir).sort()) {
    const manifest = path.join('workspaces', name, 'package.json');
    if (fs.existsSync(path.join(repositoryRoot, manifest))) files.push(manifest);
  }
  return files;
}

/**
 * Remote test runner on Lambda MicroVMs.
 *
 * The image holds the repository's node_modules (`npm ci` at build time, kept in the snapshot).
 * There is no control plane: `scripts/remote-test.mjs` runs on the developer's machine with the
 * developer's AWS credentials, starts or resumes one session MicroVM, POSTs the workspace
 * sources as a tar.gz to the MicroVM endpoint and streams the test output back.
 *
 *   developer ──RunMicrovm / CreateMicrovmAuthToken──▶ Lambda MicroVMs
 *             ──POST /sync (tar.gz), POST /run (stream)──▶ MicroVM endpoint (X-aws-proxy-auth)
 *   MicroVM: agent (root) ─▶ npx jest as uid 1000 in /opt/repo/infrastructure/workspaces/<name>
 */
export class LambdaMicrovmsRemoteTestRunnerStack extends cdk.Stack {
  /** The test runner MicroVM image. */
  public readonly microvmImage: lambda.CfnMicrovmImage;

  /** Creates the image, its roles and the log group. */
  constructor(scope: Construct, id: string, props: LambdaMicrovmsRemoteTestRunnerStackProps) {
    super(scope, id, props);

    const { project, environment, isAutoDeleteObject, params } = props;
    const removalPolicy = isAutoDeleteObject ? cdk.RemovalPolicy.DESTROY : cdk.RemovalPolicy.RETAIN;
    const namePrefix = `${project}-${environment}-rtr`;
    const repositoryRoot =
      props.repositoryRoot ?? path.join(__dirname, '..', '..', '..', '..');
    const imageSourceDir = path.join(__dirname, '..', '..', 'src', 'microvm-image');

    if (params.session.maxDurationHours > MICROVM_MAX_LIFETIME_HOURS) {
      throw new Error(`session.maxDurationHours must be at most ${MICROVM_MAX_LIFETIME_HOURS}`);
    }

    // ---- Image asset: Dockerfile + agent + dependency manifests ----------------------
    // Assembled locally at synth time (no Docker). The asset hash covers the manifests, so a
    // changed package-lock.json produces a new image version on the next deploy.
    const manifests = listManifests(repositoryRoot);
    const imageAsset = new s3assets.Asset(this, 'MicrovmImageAsset', {
      path: imageSourceDir,
      assetHashType: cdk.AssetHashType.OUTPUT,
      bundling: {
        image: cdk.DockerImage.fromRegistry('public.ecr.aws/docker/library/alpine:3'),
        local: {
          tryBundle(outputDir: string): boolean {
            fs.cpSync(imageSourceDir, outputDir, { recursive: true });
            for (const file of manifests) {
              const target = path.join(outputDir, 'manifests', file);
              fs.mkdirSync(path.dirname(target), { recursive: true });
              fs.copyFileSync(path.join(repositoryRoot, file), target);
            }
            return true;
          },
        },
      },
    });

    const microvmPrincipal = new iam.ServicePrincipal('lambda.amazonaws.com');
    const buildRole = new iam.Role(this, 'MicrovmImageBuildRole', {
      assumedBy: microvmPrincipal,
      description: 'Assumed by Lambda MicroVMs while building the remote test runner image',
    });
    imageAsset.bucket.grantRead(buildRole);

    // Tests need no AWS access. The role exists only so the MicroVM can write its logs; job
    // commands cannot reach the metadata endpoint that would hand out its credentials.
    const executionRole = new iam.Role(this, 'MicrovmExecutionRole', {
      assumedBy: microvmPrincipal,
      description: 'Assumed by remote test runner MicroVMs; writes runtime logs only',
    });

    const logGroup = new logs.LogGroup(this, 'MicrovmLogGroup', {
      logGroupName: `/lambda-microvms/${namePrefix}`,
      retention: logs.RetentionDays.ONE_WEEK,
      removalPolicy,
    });
    logGroup.grants.write(buildRole);
    logGroup.grants.write(executionRole);

    // The image build downloads packages from the npm registry.
    const internetEgressArn = `arn:${this.partition}:lambda:${this.region}:aws:network-connector:aws-network-connector:INTERNET_EGRESS`;

    this.microvmImage = new lambda.CfnMicrovmImage(this, 'TestRunnerImage', {
      name: `${namePrefix}-image`,
      description: 'Repository node_modules + an agent that runs workspace tests sent by the client',
      baseImageArn: params.microvm.baseImageArn,
      baseImageVersion: params.microvm.baseImageVersion,
      buildRoleArn: buildRole.roleArn,
      codeArtifact: { uri: imageAsset.s3ObjectUrl },
      cpuConfigurations: [{ architecture: params.microvm.architecture ?? 'ARM_64' }],
      egressNetworkConnectors: [internetEgressArn],
      environmentVariables: [],
      hooks: {
        microvmHooks: {
          run: 'ENABLED',
          runTimeoutInSeconds: 30,
          suspend: 'DISABLED',
          resume: 'DISABLED',
          terminate: 'DISABLED',
        },
        microvmImageHooks: {
          ready: 'ENABLED',
          readyTimeoutInSeconds: 120,
          // The agent loads aws-cdk-lib, TypeScript and Jest here so Lambda learns which
          // snapshot pages a test run touches and prefetches them on later starts.
          validate: 'ENABLED',
          validateTimeoutInSeconds: 600,
        },
        port: AGENT_PORT,
      },
      logging: { cloudWatch: { logGroup: logGroup.logGroupName } },
      resources: [{ minimumMemoryInMiB: params.microvm.memoryMiB }],
      // The agent installs a policy-routing rule that keeps test commands (uid 1000) away from
      // the metadata endpoint; network changes need elevated capabilities. `ALL` is the only
      // value and applies inside the VM boundary; test commands run as a non-root user.
      additionalOsCapabilities: ['ALL'],
    });
    this.microvmImage.node.addDependency(buildRole, logGroup);

    // ---- Outputs read by scripts/remote-test.mjs ------------------------------------
    new cdk.CfnOutput(this, 'MicrovmImageArn', { value: this.microvmImage.attrImageArn });
    new cdk.CfnOutput(this, 'MicrovmExecutionRoleArn', { value: executionRole.roleArn });
    new cdk.CfnOutput(this, 'MicrovmLogGroupName', { value: logGroup.logGroupName });
    new cdk.CfnOutput(this, 'AgentPort', { value: String(AGENT_PORT) });
    new cdk.CfnOutput(this, 'SessionMaxIdleSeconds', {
      value: String(params.session.maxIdleMinutes * 60),
    });
    new cdk.CfnOutput(this, 'SessionSuspendedSeconds', {
      value: String(params.session.suspendedHours * 3600),
    });
    new cdk.CfnOutput(this, 'SessionMaxDurationSeconds', {
      value: String(params.session.maxDurationHours * 3600),
    });
  }
}
