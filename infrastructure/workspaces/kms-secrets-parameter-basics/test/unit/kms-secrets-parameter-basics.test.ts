import * as cdk from 'aws-cdk-lib';
import * as lambda from 'aws-cdk-lib/aws-lambda';
import { Match, Template } from 'aws-cdk-lib/assertions';
import { allFeaturesParams, buildStack, testParams } from 'test/helpers';

describe('KMS key', () => {
    const template = Template.fromStack(buildStack());

    test('rotation is enabled with the configured period and pending window', () => {
        template.hasResourceProperties('AWS::KMS::Key', {
            EnableKeyRotation: true,
            RotationPeriodInDays: 365,
            PendingWindowInDays: 7,
        });
    });

    test('the key policy delegates to IAM through the account root principal', () => {
        template.hasResourceProperties('AWS::KMS::Key', {
            KeyPolicy: {
                Statement: Match.arrayWith([
                    Match.objectLike({
                        Action: 'kms:*',
                        Effect: 'Allow',
                        Principal: { AWS: { 'Fn::Join': ['', ['arn:', { Ref: 'AWS::Partition' }, ':iam::123456789012:root']] } },
                        Resource: '*',
                    }),
                ]),
            },
        });
    });

    test('the reader role may decrypt only through Secrets Manager (kms:ViaService)', () => {
        template.hasResourceProperties('AWS::KMS::Key', {
            KeyPolicy: {
                Statement: Match.arrayWith([
                    Match.objectLike({
                        Action: 'kms:Decrypt',
                        Condition: { StringEquals: { 'kms:ViaService': 'secretsmanager.ap-northeast-1.amazonaws.com' } },
                        Principal: { AWS: { 'Fn::GetAtt': [Match.stringLikeRegexp('^ConfigReaderRole'), 'Arn'] } },
                    }),
                ]),
            },
        });
    });

    test('an alias names the key', () => {
        template.hasResourceProperties('AWS::KMS::Alias', { AliasName: 'alias/example-test-app-config' });
    });

    test('destroyOnRemoval=false retains the key, the secret and the parameters', () => {
        const retained = Template.fromStack(buildStack(testParams((p) => ({ ...p, destroyOnRemoval: false }))));
        for (const type of ['AWS::KMS::Key', 'AWS::SecretsManager::Secret', 'AWS::SSM::Parameter']) {
            const resources = Object.values(retained.findResources(type));
            expect(resources.length).toBeGreaterThan(0);
            resources.forEach((r) => expect(r.DeletionPolicy).toBe('Retain'));
        }
    });
});

describe('Secrets Manager secret', () => {
    const template = Template.fromStack(buildStack());

    test('the password is generated and encrypted with the customer managed key', () => {
        template.hasResourceProperties('AWS::SecretsManager::Secret', {
            Name: 'example-test/app/credentials',
            KmsKeyId: { 'Fn::GetAtt': [Match.stringLikeRegexp('^AppConfigKey'), 'Arn'] },
            GenerateSecretString: {
                SecretStringTemplate: '{"username":"app_user"}',
                GenerateStringKey: 'password',
                PasswordLength: 32,
                ExcludePunctuation: true,
            },
        });
    });

    test('no secret value is in the template', () => {
        template.hasResourceProperties('AWS::SecretsManager::Secret', { SecretString: Match.absent() });
    });
});

describe('Parameter Store', () => {
    const template = Template.fromStack(buildStack());

    test('a standard-tier String parameter', () => {
        template.hasResourceProperties('AWS::SSM::Parameter', {
            Name: '/example/test/app/log-level',
            Type: 'String',
            Value: 'INFO',
            Tier: 'Standard',
        });
    });

    test('an advanced-tier String parameter with JSON feature flags', () => {
        template.hasResourceProperties('AWS::SSM::Parameter', {
            Name: '/example/test/app/feature-flags',
            Type: 'String',
            Value: '{"newCheckout":false,"darkMode":true}',
            Tier: 'Advanced',
        });
    });

    test('no SecureString parameter is created (CloudFormation cannot create one)', () => {
        const parameters = Object.values(template.findResources('AWS::SSM::Parameter'));
        parameters.forEach((r) => expect(r.Properties.Type).not.toBe('SecureString'));
    });

    test('createAdvancedParameter=false creates only the standard parameter', () => {
        const t = Template.fromStack(buildStack(testParams((p) => ({ ...p, createAdvancedParameter: false }))));
        t.resourceCountIs('AWS::SSM::Parameter', 1);
    });
});

describe('Reader function', () => {
    const template = Template.fromStack(buildStack());

    test('environment variables hold identifiers only', () => {
        template.hasResourceProperties('AWS::Lambda::Function', {
            Runtime: 'python3.15',
            Environment: {
                Variables: {
                    SECRET_ARN: { Ref: Match.stringLikeRegexp('^AppSecret') },
                    PARAMETER_NAMES: {
                        'Fn::Join': ['', [{ Ref: Match.stringLikeRegexp('^LogLevelParameter') }, ',', { Ref: Match.stringLikeRegexp('^FeatureFlagsParameter') }]],
                    },
                    CACHE_TTL_SECONDS: '300',
                },
            },
        });
        const json = JSON.stringify(template.findResources('AWS::Lambda::Function'));
        expect(json).not.toContain('{{resolve:secretsmanager');
    });

    test('the role has no managed policy and least-privilege statements', () => {
        template.hasResourceProperties('AWS::IAM::Role', { ManagedPolicyArns: Match.absent() });
        template.hasResourceProperties('AWS::IAM::Policy', {
            PolicyDocument: {
                Statement: Match.arrayWith([
                    { Action: ['logs:CreateLogStream', 'logs:PutLogEvents'], Effect: 'Allow', Resource: { 'Fn::GetAtt': [Match.stringLikeRegexp('^ConfigReaderLogGroup'), 'Arn'] } },
                    { Action: ['secretsmanager:GetSecretValue', 'secretsmanager:DescribeSecret'], Effect: 'Allow', Resource: { Ref: Match.stringLikeRegexp('^AppSecret') } },
                ]),
            },
        });
        const policies = JSON.stringify(template.findResources('AWS::IAM::Policy'));
        expect(policies).not.toContain('"Resource":"*"');
        expect(policies).not.toContain('kms:');
    });

    test('the log group has the configured retention', () => {
        template.hasResourceProperties('AWS::Logs::LogGroup', { LogGroupName: '/aws/lambda/example-test-config-reader', RetentionInDays: 14 });
    });

    test('no extension layer by default', () => {
        template.hasResourceProperties('AWS::Lambda::Function', { Layers: Match.absent() });
    });
});

describe('Optional features', () => {
    const template = Template.fromStack(buildStack(allFeaturesParams()));

    test('the Parameters and Secrets Lambda Extension layer and its settings', () => {
        template.hasResourceProperties('AWS::Lambda::Function', {
            Layers: [Match.stringLikeRegexp('AWS-Parameters-and-Secrets-Lambda-Extension')],
            Environment: {
                Variables: Match.objectLike({
                    PARAMETERS_SECRETS_EXTENSION_HTTP_PORT: '2773',
                    PARAMETERS_SECRETS_EXTENSION_CACHE_SIZE: '100',
                    SECRETS_MANAGER_TTL: '300',
                    SSM_PARAMETER_STORE_TTL: '300',
                    SECURE_PARAMETER_NAME: '/example/test/app/api-token',
                }),
            },
        });
    });

    test('the imported SecureString parameter is readable by the role', () => {
        template.hasResourceProperties('AWS::IAM::Policy', {
            PolicyDocument: {
                Statement: Match.arrayWith([
                    Match.objectLike({
                        Action: Match.arrayWith(['ssm:GetParameter']),
                        Resource: { 'Fn::Join': ['', ['arn:', { Ref: 'AWS::Partition' }, ':ssm:ap-northeast-1:123456789012:parameter/example/test/app/api-token']] },
                    }),
                ]),
            },
        });
    });

    test('decrypting the SecureString needs kms:Decrypt in the role policy (no kms:ViaService condition)', () => {
        template.hasResourceProperties('AWS::IAM::Policy', {
            PolicyDocument: {
                Statement: Match.arrayWith([
                    { Action: 'kms:Decrypt', Effect: 'Allow', Resource: { 'Fn::GetAtt': [Match.stringLikeRegexp('^AppConfigKey'), 'Arn'] } },
                ]),
            },
        });
    });
});

describe('Anti-pattern: a secret value in an environment variable', () => {
    test('with @aws-cdk/core:checkSecretUsage, synth fails when a SecretValue is put in an environment variable', () => {
        const app = new cdk.App({ context: { '@aws-cdk/core:checkSecretUsage': true } });
        const stack = buildStack(testParams(), app);
        (stack.node.findChild('ConfigReader') as lambda.Function).addEnvironment('DB_PASSWORD', stack.secret.secretValueFromJson('password').toString());
        expect(() => Template.fromStack(stack)).toThrow(/Synthing a secret value to .*environment\/variables\/DB_PASSWORD/);
    });

    test('unsafeUnwrap() passes synth but writes a dynamic reference that CloudFormation resolves into plaintext configuration', () => {
        const stack = buildStack();
        (stack.node.findChild('ConfigReader') as lambda.Function).addEnvironment('DB_PASSWORD', stack.secret.secretValueFromJson('password').unsafeUnwrap());
        const json = JSON.stringify(Template.fromStack(stack).findResources('AWS::Lambda::Function'));
        expect(json).toContain('{{resolve:secretsmanager:');
    });
});
