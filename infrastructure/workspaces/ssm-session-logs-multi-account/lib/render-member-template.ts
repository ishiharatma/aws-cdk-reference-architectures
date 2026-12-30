import * as cdk from 'aws-cdk-lib';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { MemberAccountStack, MemberAccountStackProps } from 'lib/stacks/member-account-stack';

/** Limit for a template that is passed inline as `TemplateBody`. */
const MAX_TEMPLATE_BODY_BYTES = 51_200;

/**
 * Synthesizes {@link MemberAccountStack} in an app of its own and returns the template as JSON for a StackSet.
 *
 * @param props - properties of the member account stack
 * @returns CloudFormation template that needs no CDK bootstrap in the member accounts
 */
export function renderMemberTemplate(props: MemberAccountStackProps): string {
  // An app inherits its output directory from the CDK CLI (CDK_OUTDIR). Without its own directory, this
  // inner app would overwrite the assembly of the real app.
  const outdir = fs.mkdtempSync(path.join(os.tmpdir(), 'member-template-'));
  try {
    const app = new cdk.App({
      outdir,
      autoSynth: false,
      analyticsReporting: false,
      postCliContext: { 'aws:cdk:enable-path-metadata': false, 'aws:cdk:enable-asset-metadata': false },
    });
    const stack = new MemberAccountStack(app, 'MemberAccount', {
      ...props,
      // No bootstrap version rule and no assets: member accounts do not have to be bootstrapped
      synthesizer: new cdk.BootstraplessSynthesizer(),
    });
    const body = JSON.stringify(app.synth().getStackArtifact(stack.artifactId).template);
    if (Buffer.byteLength(body) > MAX_TEMPLATE_BODY_BYTES) {
      throw new Error(`The member account template exceeds ${MAX_TEMPLATE_BODY_BYTES} bytes`);
    }
    return body;
  } finally {
    fs.rmSync(outdir, { recursive: true, force: true });
  }
}
