import * as cdk from 'aws-cdk-lib';
import * as ec2 from 'aws-cdk-lib/aws-ec2';
import * as ecs from 'aws-cdk-lib/aws-ecs';
import * as elbv2 from 'aws-cdk-lib/aws-elasticloadbalancingv2';
import * as logs from 'aws-cdk-lib/aws-logs';
import * as s3 from 'aws-cdk-lib/aws-s3';
import { Construct } from 'constructs';
import { SampleServiceParams } from 'lib/types';

/** Props for {@link SampleEcsServiceConstruct}. */
export interface SampleEcsServiceConstructProps {
    readonly project: string;
    readonly environment: string;
    readonly params: SampleServiceParams;
    readonly isAutoDeleteObject: boolean;
}

/**
 * The workload being monitored: a public ALB in front of an ECS Fargate service.
 *
 * To keep the sample cheap there is no NAT gateway: tasks run in public subnets with a public IP so they
 * can pull the image, and their security group only accepts traffic from the ALB. Use private subnets
 * with a NAT gateway or VPC endpoints for real workloads.
 */
export class SampleEcsServiceConstruct extends Construct {
    /** VPC of the sample */
    public readonly vpc: ec2.IVpc;
    /** ECS cluster (Container Insights enabled; the scheduled-up gate reads its metrics) */
    public readonly cluster: ecs.ICluster;
    /** ECS service */
    public readonly service: ecs.IBaseService;
    /** Load balancer */
    public readonly loadBalancer: elbv2.IApplicationLoadBalancer;
    /** `LoadBalancer` dimension value */
    public readonly loadBalancerFullName: string;
    /** `TargetGroup` dimension value */
    public readonly targetGroupFullName: string;
    /** AZs of the subnets the service runs in */
    public readonly availabilityZones: string[];

    /** Creates the VPC, the cluster, the service and the ALB. */
    constructor(scope: Construct, id: string, props: SampleEcsServiceConstructProps) {
        super(scope, id);
        const p = props.params;
        if (p.availabilityZones.length < 2 || p.availabilityZones.length > 3) {
            throw new Error('service.availabilityZones: 2 or 3 AZs are required');
        }
        const prefix = `${props.project}-${props.environment}`;

        const vpc = new ec2.Vpc(this, 'Vpc', {
            ipAddresses: ec2.IpAddresses.cidr(p.vpcCidr),
            availabilityZones: p.availabilityZones,
            natGateways: 0,
            subnetConfiguration: [{ name: 'Public', subnetType: ec2.SubnetType.PUBLIC, cidrMask: 24 }],
        });
        vpc.addFlowLog('FlowLog', {
            destination: ec2.FlowLogDestination.toCloudWatchLogs(
                new logs.LogGroup(this, 'FlowLogGroup', {
                    retention: logs.RetentionDays.ONE_WEEK,
                    removalPolicy: cdk.RemovalPolicy.DESTROY,
                }),
            ),
        });
        this.vpc = vpc;
        this.availabilityZones = vpc.publicSubnets.map((subnet) => subnet.availabilityZone);

        const cluster = new ecs.Cluster(this, 'Cluster', {
            vpc,
            clusterName: `${prefix}-cluster`,
            containerInsightsV2: ecs.ContainerInsights.ENABLED,
        });
        this.cluster = cluster;

        const taskDefinition = new ecs.FargateTaskDefinition(this, 'TaskDefinition', {
            cpu: p.cpu,
            memoryLimitMiB: p.memoryLimitMiB,
        });
        taskDefinition.addContainer('App', {
            image: ecs.ContainerImage.fromRegistry(p.containerImage),
            portMappings: [{ containerPort: p.containerPort }],
            logging: ecs.LogDrivers.awsLogs({
                streamPrefix: 'app',
                logGroup: new logs.LogGroup(this, 'AppLogGroup', {
                    retention: logs.RetentionDays.ONE_WEEK,
                    removalPolicy: cdk.RemovalPolicy.DESTROY,
                }),
            }),
        });

        const albSecurityGroup = new ec2.SecurityGroup(this, 'AlbSecurityGroup', {
            vpc,
            description: 'Sample ALB: HTTP from anywhere',
            allowAllOutbound: false,
        });
        albSecurityGroup.addIngressRule(ec2.Peer.anyIpv4(), ec2.Port.tcp(80), 'HTTP from anywhere (sample)');

        const serviceSecurityGroup = new ec2.SecurityGroup(this, 'ServiceSecurityGroup', {
            vpc,
            description: 'Sample service: traffic from the ALB only',
            allowAllOutbound: true,
        });
        serviceSecurityGroup.addIngressRule(albSecurityGroup, ec2.Port.tcp(p.containerPort), 'From the ALB');
        albSecurityGroup.addEgressRule(serviceSecurityGroup, ec2.Port.tcp(p.containerPort), 'To the service');

        const service = new ecs.FargateService(this, 'Service', {
            cluster,
            serviceName: `${prefix}-web`,
            taskDefinition,
            desiredCount: p.desiredCount,
            assignPublicIp: true,
            vpcSubnets: { subnetType: ec2.SubnetType.PUBLIC },
            securityGroups: [serviceSecurityGroup],
            minHealthyPercent: 100,
            circuitBreaker: { enable: true, rollback: true },
        });
        this.service = service;

        if (p.schedule) {
            const scaling = service.autoScaleTaskCount({ minCapacity: 0, maxCapacity: p.desiredCount });
            scaling.scaleOnSchedule('Start', {
                schedule: appScheduleFromCron(p.schedule.startCron),
                timeZone: cdk.TimeZone.of(p.schedule.timeZone),
                minCapacity: p.desiredCount,
                maxCapacity: p.desiredCount,
            });
            scaling.scaleOnSchedule('Stop', {
                schedule: appScheduleFromCron(p.schedule.stopCron),
                timeZone: cdk.TimeZone.of(p.schedule.timeZone),
                minCapacity: 0,
                maxCapacity: 0,
            });
        }

        const accessLogBucket = new s3.Bucket(this, 'AccessLogBucket', {
            blockPublicAccess: s3.BlockPublicAccess.BLOCK_ALL,
            encryption: s3.BucketEncryption.S3_MANAGED,
            enforceSSL: true,
            removalPolicy: cdk.RemovalPolicy.DESTROY,
            autoDeleteObjects: props.isAutoDeleteObject,
            lifecycleRules: [{ expiration: cdk.Duration.days(30) }],
        });

        const loadBalancer = new elbv2.ApplicationLoadBalancer(this, 'Alb', {
            vpc,
            internetFacing: true,
            securityGroup: albSecurityGroup,
            vpcSubnets: { subnetType: ec2.SubnetType.PUBLIC },
        });
        loadBalancer.logAccessLogs(accessLogBucket, 'alb');
        this.loadBalancer = loadBalancer;
        this.loadBalancerFullName = loadBalancer.loadBalancerFullName;

        const listener = loadBalancer.addListener('Http', { port: 80, open: false });
        const targetGroup = listener.addTargets('Web', {
            port: p.containerPort,
            protocol: elbv2.ApplicationProtocol.HTTP,
            targets: [service],
            healthCheck: {
                path: p.healthCheckPath,
                interval: cdk.Duration.seconds(15),
                healthyThresholdCount: 2,
                unhealthyThresholdCount: 2,
            },
            deregistrationDelay: cdk.Duration.seconds(30),
        });
        this.targetGroupFullName = targetGroup.targetGroupFullName;
    }
}

/** Accept `cron(m h dom mon dow year)` and turn it into an Application Auto Scaling schedule. */
function appScheduleFromCron(expression: string): cdk.aws_applicationautoscaling.Schedule {
    const match = /^cron\((.+)\)$/.exec(expression.trim());
    if (!match) {
        throw new Error(`service.schedule: a cron(...) expression is required (got ${expression})`);
    }
    return cdk.aws_applicationautoscaling.Schedule.expression(`cron(${match[1]})`);
}
