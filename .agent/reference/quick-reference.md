# Quick Reference

Detailed reference for `.agent/AGENT.md` — command cheatsheet and external links.

## NPM Workspace Commands

Run these in `infrastructure/`.

### Root Level

```bash
npm install
npm run build --workspaces
npm test --workspaces
npm run lint --workspaces
```

### Workspace-Specific

```bash
npm <command> -w workspaces/<architecture-name>

# Examples:
npm test -w workspaces/vpc-basics
npm run build -w workspaces/vpc-basics
npm run lint:fix -w workspaces/vpc-basics
npm install <package> -w workspaces/<name>
npm run synth -w workspaces/<name>
npm run stage:deploy:all -w workspaces/<name>
```

## Environment Variables

```bash
# Required for deployment: the npm scripts use the AWS profile "${PROJECT}-${ENV}"
export PROJECT=your-project
export ENV=dev
export AWS_PROFILE=${PROJECT}-${ENV}
export CDK_DEFAULT_ACCOUNT=$(aws sts get-caller-identity --query Account --output text)
export CDK_DEFAULT_REGION=us-east-1
```

## Learning Resources

### Internal

- `.github/instructions/readme-template.md` - README writing guide
- `.github/instructions/readme-template-ja.md` - Japanese README guide
- `infrastructure/workspaces/cicd-cloudfront-s3/` - Reference implementation and README
- `templates/` - Project templates
- `docs/knowledge/` - Verified AWS/CDK facts and pitfalls
- `cdk-ts-dev-guide` skill - reusable CDK design/testing/naming patterns
- `cdk-testing` skill (+ `test-writer` subagent) - unit/snapshot/validation/compliance test patterns
- `aws-icon-diagram` skill - `overview.drawio.svg` architecture diagrams

### External

- [AWS CDK Documentation](https://docs.aws.amazon.com/cdk/)
- [AWS Well-Architected Framework](https://aws.amazon.com/architecture/well-architected/)
- [CDK Best Practices](https://docs.aws.amazon.com/cdk/v2/guide/best-practices.html)
- [CDK Testing Guide](https://docs.aws.amazon.com/cdk/v2/guide/testing.html)
