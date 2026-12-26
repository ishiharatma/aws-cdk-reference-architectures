import { Template } from 'aws-cdk-lib/assertions';
import { buildStage, globalStackOf, testParams } from 'test/helpers';

describe('OpsNotificationBaselineStage', () => {
    test('a us-east-1 stack carries only the events delivered there (Health of global services, sign-in)', () => {
        const stage = buildStage();
        expect(stage.globalStack).toBeDefined();
        expect(stage.globalStack?.region).toBe('us-east-1');
        expect(stage.globalStack?.stackName).toBe('example-test-ops-notification-baseline-global');
        const template = Template.fromStack(globalStackOf(stage));
        const names = Object.values(template.findResources('AWS::Events::Rule')).map((r) => r.Properties.Name as string);
        expect(names.sort()).toEqual([
            'example-test-ops-health-issue',
            'example-test-ops-health-scheduled-change',
            'example-test-ops-root-sign-in',
        ]);
        // Its own topic, key and dead-letter alarm: SNS targets and alarm actions must be in the rule's region.
        template.resourceCountIs('AWS::SNS::Topic', 1);
        template.resourceCountIs('AWS::KMS::Key', 1);
        template.resourceCountIs('AWS::CloudWatch::Alarm', 1);
    });

    test('no us-east-1 stack when the home region is us-east-1', () => {
        expect(buildStage(testParams(), 'us-east-1').globalStack).toBeUndefined();
    });

    test('no us-east-1 stack when disabled', () => {
        expect(buildStage(testParams((p) => ({ ...p, globalRegionStack: false }))).globalStack).toBeUndefined();
    });
});
