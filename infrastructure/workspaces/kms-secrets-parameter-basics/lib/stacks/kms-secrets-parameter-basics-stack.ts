import * as fs from 'fs';
import * as path from 'path';
import * as cdk from 'aws-cdk-lib';
import * as iam from 'aws-cdk-lib/aws-iam';
import * as kms from 'aws-cdk-lib/aws-kms';
import * as lambda from 'aws-cdk-lib/aws-lambda';
import * as logs from 'aws-cdk-lib/aws-logs';
import * as secretsmanager from 'aws-cdk-lib/aws-secretsmanager';
import * as ssm from 'aws-cdk-lib/aws-ssm';
import { Construct } from 'constructs';
import { Environment } from '@common/parameters/environments';
import { EnvParams } from 'parameters/environments';

/** Props for {@link KmsSecretsParameterBasicsStack}. */
export interface KmsSecretsParameterBasicsStackProps extends cdk.StackProps {
    readonly project: string;
    readonly environment: Environment;
    readonly params: EnvParams;
}

/**
 * Where to keep configuration and secrets: a customer managed KMS key, a Secrets Manager secret encrypted
 * with it, Parameter Store String parameters (standard and advanced tier), and a Lambda function that reads
 * them with least-privilege permissions.
 */
export class KmsSecretsParameterBasicsStack extends cdk.Stack {
    /** Customer managed key for the secret (and for SecureString parameters created outside CDK) */
    public readonly key: kms.IKey;
    /** Application credentials with a generated password */
    public readonly secret: secretsmanager.ISecret;
    /** Standard-tier String parameter */
    public readonly logLevelParameter: ssm.IStringParameter;
    /** Advanced-tier String parameter (only when `createAdvancedParameter` is true) */
    public readonly featureFlagsParameter?: ssm.IStringParameter;
    /** Function that reads the secret and the parameters */
    public readonly configReader: lambda.IFunction;

    /** Creates the key, the secret, the parameters and the reader function. */
    constructor(scope: Construct, id: string, props: KmsSecretsParameterBasicsStackProps) {
        super(scope, id, props);
        const p = props.params.kmsSecretsParameter;
        const prefix = `${props.project}-${props.environment}`;
        const parameterPath = `/${props.project}/${props.environment}/app`;
        const removalPolicy = p.destroyOnRemoval ? cdk.RemovalPolicy.DESTROY : cdk.RemovalPolicy.RETAIN;

        // ------------------------------------------------------------------ KMS
        // No `policy` is given, so CDK writes the default key policy: one statement that gives the account
        // root principal kms:*. That does not mean "everyone in the account"; it delegates access control to
        // IAM, so a principal in this account can use the key only when its own IAM policy allows it
        // (grantRead below adds exactly that). Without this statement the key could become unmanageable.
        const key = new kms.Key(this, 'AppConfigKey', {
            alias: `alias/${prefix}-app-config`,
            description: `Encrypts the ${prefix} application secrets and SecureString parameters`,
            enableKeyRotation: true,
            rotationPeriod: cdk.Duration.days(p.keyRotationPeriodDays),
            pendingWindow: cdk.Duration.days(p.keyPendingWindowDays),
            removalPolicy,
        });
        this.key = key;

        // ------------------------------------------------------------------ Secrets Manager
        // Secrets Manager generates the password at deploy time: it is never in the code, the template or
        // the CloudFormation console. Only the JSON template (user name) is in the template.
        const secret = new secretsmanager.Secret(this, 'AppSecret', {
            secretName: `${prefix}/app/credentials`,
            description: `Credentials used by the ${prefix} application`,
            encryptionKey: key,
            generateSecretString: {
                secretStringTemplate: JSON.stringify({ username: p.secretUsername }),
                generateStringKey: 'password',
                passwordLength: p.passwordLength,
                excludePunctuation: true,
            },
            removalPolicy,
        });
        this.secret = secret;

        // ------------------------------------------------------------------ Parameter Store
        // CloudFormation (AWS::SSM::Parameter) can create only String and StringList, so CDK cannot create a
        // SecureString. Put SecureString values with the CLI and import them (see existingSecureStringParameterName).
        const logLevelParameter = new ssm.StringParameter(this, 'LogLevelParameter', {
            parameterName: `${parameterPath}/log-level`,
            description: 'Application log level (plain configuration, not a secret)',
            stringValue: p.logLevel,
            tier: ssm.ParameterTier.STANDARD,
        });
        logLevelParameter.applyRemovalPolicy(removalPolicy);
        this.logLevelParameter = logLevelParameter;

        const readableParameters: ssm.IStringParameter[] = [this.logLevelParameter];
        if (p.createAdvancedParameter) {
            // Advanced tier: values up to 8 KB, parameter policies (expiration, notification), sharing with
            // other accounts through AWS RAM. Billed per parameter per month, unlike the free standard tier.
            const featureFlagsParameter = new ssm.StringParameter(this, 'FeatureFlagsParameter', {
                parameterName: `${parameterPath}/feature-flags`,
                description: 'Feature flags as JSON (advanced tier)',
                stringValue: JSON.stringify(p.featureFlags),
                tier: ssm.ParameterTier.ADVANCED,
            });
            featureFlagsParameter.applyRemovalPolicy(removalPolicy);
            readableParameters.push(featureFlagsParameter);
            this.featureFlagsParameter = featureFlagsParameter;
        }

        // ------------------------------------------------------------------ Lambda
        const logGroup = new logs.LogGroup(this, 'ConfigReaderLogGroup', {
            logGroupName: `/aws/lambda/${prefix}-config-reader`,
            retention: p.logRetentionDays as logs.RetentionDays,
            removalPolicy,
        });
        // An explicit role instead of AWSLambdaBasicExecutionRole: write access to this log group only
        const role = new iam.Role(this, 'ConfigReaderRole', {
            assumedBy: new iam.ServicePrincipal('lambda.amazonaws.com'),
            description: 'Reads the app secret and parameters',
        });
        logGroup.grants.write(role);

        const environment: Record<string, string> = {
            // Only identifiers go into environment variables, never values
            SECRET_ARN: secret.secretArn,
            PARAMETER_NAMES: readableParameters.map((param) => param.parameterName).join(','),
            CACHE_TTL_SECONDS: '300',
        };

        const configReader = new lambda.Function(this, 'ConfigReader', {
            functionName: `${prefix}-config-reader`,
            description: 'Reads the app secret and parameters (returns metadata only)',
            runtime: lambda.Runtime.PYTHON_3_15,
            handler: 'index.handler',
            code: lambda.Code.fromInline(
                fs.readFileSync(path.join(__dirname, '../../lambda/config-reader/index.py'), 'utf8'),
            ),
            role,
            logGroup,
            timeout: cdk.Duration.seconds(10),
            memorySize: 256,
            environment,
            paramsAndSecrets: p.useParamsAndSecretsExtension
                ? lambda.ParamsAndSecretsLayerVersion.fromVersion(lambda.ParamsAndSecretsVersions.V1_0_103, {
                      cacheSize: 100,
                      secretsManagerTtl: cdk.Duration.seconds(300),
                      parameterStoreTtl: cdk.Duration.seconds(300),
                      logLevel: lambda.ParamsAndSecretsLogLevel.WARN,
                  })
                : undefined,
        });

        this.configReader = configReader;

        // Least privilege: GetSecretValue/DescribeSecret on this secret, and kms:Decrypt on this key only
        // through Secrets Manager (kms:ViaService condition). The same permissions serve the extension,
        // which calls the APIs with the function's credentials.
        secret.grantRead(role);
        readableParameters.forEach((param) => param.grantRead(role));

        if (p.existingSecureStringParameterName) {
            const secureParameter = ssm.StringParameter.fromSecureStringParameterAttributes(this, 'ExistingSecureString', {
                parameterName: p.existingSecureStringParameterName,
                encryptionKey: key,
            });
            // ssm:GetParameter* on the parameter and kms:Decrypt on the key
            secureParameter.grantRead(role);
            configReader.addEnvironment('SECURE_PARAMETER_NAME', p.existingSecureStringParameterName);
        }

        // ------------------------------------------------------------------ Outputs (identifiers only)
        new cdk.CfnOutput(this, 'KeyAlias', { value: `alias/${prefix}-app-config` });
        new cdk.CfnOutput(this, 'SecretArn', { value: secret.secretArn });
        new cdk.CfnOutput(this, 'ParameterNames', { value: environment.PARAMETER_NAMES });
        new cdk.CfnOutput(this, 'ConfigReaderFunctionName', { value: configReader.functionName });
    }
}
