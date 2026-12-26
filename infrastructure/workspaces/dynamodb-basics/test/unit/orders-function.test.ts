import { Match, Template } from 'aws-cdk-lib/assertions';
import { buildStack, testParams } from 'test/helpers';

/** Resources of a template, as returned by `findResources`. */
type Resources = Record<string, { Properties: { PolicyDocument: { Statement: Statement[] } } }>;
/** IAM policy statement as rendered in the template. */
interface Statement {
    Sid?: string;
    Action: string | string[];
    Resource: unknown;
}

/** Every statement of every IAM policy in the template. */
function statements(template: Template): Statement[] {
    const policies = template.findResources('AWS::IAM::Policy') as Resources;
    return Object.values(policies).flatMap((p) => p.Properties.PolicyDocument.Statement);
}

/** Every action granted by the template's IAM policies. */
function actions(template: Template): string[] {
    return statements(template).flatMap((s) => (Array.isArray(s.Action) ? s.Action : [s.Action]));
}

describe('OrdersFunctionConstruct', () => {
    const template = Template.fromStack(buildStack());

    test('Python function with the table, GSI and TTL settings in its environment', () => {
        template.hasResourceProperties('AWS::Lambda::Function', {
            FunctionName: 'example-test-orders-api',
            Runtime: 'python3.15',
            Architectures: ['arm64'],
            Handler: 'index.handler',
            Code: { ZipFile: Match.stringLikeRegexp('def handler') },
            Environment: {
                Variables: {
                    TABLE_NAME: { Ref: Match.stringLikeRegexp('OrdersTable') },
                    GSI_NAME: 'GSI1',
                    TTL_ATTRIBUTE: 'expiresAt',
                    ORDER_TTL_DAYS: '7',
                },
            },
        });
    });

    test('logs go to a dedicated log group with retention; no AWSLambdaBasicExecutionRole', () => {
        template.hasResourceProperties('AWS::Logs::LogGroup', {
            LogGroupName: '/aws/lambda/example-test-orders-api',
            RetentionInDays: 7,
        });
        template.hasResourceProperties('AWS::IAM::Role', { ManagedPolicyArns: Match.absent() });
    });

    test('fine-grained: PutItem on the table, Query on the table and GSI1 only', () => {
        expect(actions(template).filter((a) => a.startsWith('dynamodb:')).sort()).toEqual([
            'dynamodb:PutItem',
            'dynamodb:Query',
        ]);
        const query = statements(template).find((s) => s.Sid === 'QueryOrders');
        expect(JSON.stringify(query?.Resource)).toContain('/index/GSI1');
        expect(JSON.stringify(query?.Resource)).not.toContain('/index/*');
    });

    test('readWriteData: every data-plane action on the table and index/*', () => {
        const t = Template.fromStack(buildStack(testParams({ grantMode: 'readWriteData' })));
        const granted = actions(t);
        for (const action of ['dynamodb:GetItem', 'dynamodb:Scan', 'dynamodb:DeleteItem', 'dynamodb:BatchWriteItem']) {
            expect(granted).toContain(action);
        }
        expect(JSON.stringify(statements(t))).toContain('/index/*');
    });

    test.each(['fineGrained', 'readWriteData'] as const)(
        'customer managed key: %s also grants KMS use of the table key',
        (grantMode) => {
            const t = Template.fromStack(buildStack(testParams({ encryption: 'customerManaged', grantMode })));
            expect(actions(t)).toEqual(expect.arrayContaining(['kms:Decrypt', 'kms:GenerateDataKey*']));
        },
    );

    test('fine-grained KMS statement is limited to calls made through DynamoDB', () => {
        const t = Template.fromStack(buildStack(testParams({ encryption: 'customerManaged' })));
        const kms = statements(t).find((s) => s.Sid === 'UseTableKeyThroughDynamoDb') as Statement & { Condition: unknown };
        expect(kms.Condition).toEqual({ StringEquals: { 'kms:ViaService': 'dynamodb.ap-northeast-1.amazonaws.com' } });
    });

    test('no KMS permissions when the table uses the AWS owned key', () => {
        expect(actions(template).filter((a) => a.startsWith('kms:'))).toEqual([]);
    });
});
