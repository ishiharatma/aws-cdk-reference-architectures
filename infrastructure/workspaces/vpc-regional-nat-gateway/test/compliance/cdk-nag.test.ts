import * as cdk from 'aws-cdk-lib';
import { formatNagFindings, nagFindings } from '@common/helpers/cdk-nag';
import { RegionalNatEipMode } from 'parameters/environments';
import { buildStack } from '../helpers/stack';

describe.each<RegionalNatEipMode>(['auto', 'fixedEip', 'perAzEips'])(
  'CDK Nag AwsSolutions Pack (%s)',
  (eipMode) => {
    const app = new cdk.App();
    const stack = buildStack({ app, nat: { eipMode } });
    app.synth();

    test('stack has no unsuppressed findings', () => {
      expect(formatNagFindings(nagFindings(stack))).toBe('');
    });
  }
);
