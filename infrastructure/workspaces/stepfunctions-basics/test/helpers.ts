import * as cdk from 'aws-cdk-lib';
import { Environment } from '@common/parameters/environments';
import { EnvParams, params } from 'parameters/environments';
import { StepFunctionsBasicsStack } from 'lib/stacks/stepfunctions-basics-stack';
import { StepFunctionsBasicsParams } from 'lib/types';
import 'test/parameters';

export const testEnv = { account: '123456789012', region: 'ap-northeast-1' };
export const projectName = 'example';

/** Test parameters with optional overrides of the pattern parameters. */
export function testParams(override: (p: StepFunctionsBasicsParams) => StepFunctionsBasicsParams = (p) => p): EnvParams {
    const base = params[Environment.TEST];
    if (!base) {
        throw new Error('No parameters found for environment: test');
    }
    return { ...base, orderFlow: override(base.orderFlow) };
}

/** Build the stack in a new app. */
export function buildStack(envParams: EnvParams = testParams(), app: cdk.App = new cdk.App()): StepFunctionsBasicsStack {
    return new StepFunctionsBasicsStack(app, `${projectName}-test-stepfunctions-basics`, {
        project: projectName,
        environment: Environment.TEST,
        env: testEnv,
        params: envParams,
    });
}

/** The state machine definition (ASL) of a synthesized template, parsed from its DefinitionString. */
// eslint-disable-next-line @typescript-eslint/no-explicit-any
export function definitionOf(template: { findResources(type: string): Record<string, any> }): any {
    const machines = Object.values(template.findResources('AWS::StepFunctions::StateMachine'));
    if (machines.length !== 1) {
        throw new Error(`expected one state machine, found ${machines.length}`);
    }
    const def = machines[0].Properties.DefinitionString;
    // DefinitionString is Fn::Join ['', [...strings and tokens]]; tokens are replaced by placeholders.
    const parts: unknown[] = def['Fn::Join'][1];
    const text = parts.map((x) => (typeof x === 'string' ? x : 'TOKEN')).join('');
    return JSON.parse(text);
}
