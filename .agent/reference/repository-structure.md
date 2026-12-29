# Repository Structure & Coding Conventions

Detailed reference for `.agent/AGENT.md` — read this when creating new files, organizing code, or naming things.

## Repository Structure

```text
aws-cdk-reference-architectures/
├── infrastructure/               # CDK source code (npm workspaces root)
│   ├── common/                   # Shared constructs, types and helpers
│   ├── workspaces/               # Individual architecture workspaces
│   │   └── <architecture-name>/
│   ├── package.json              # Root workspace configuration
│   └── tsconfig.base.json        # Base TypeScript configuration
├── docs/
│   └── knowledge/                # Verified AWS/CDK facts and pitfalls
├── pages/                        # Public pattern listing (patterns.json)
├── scripts/                      # Scaffolding and check scripts
├── templates/                    # Workspace templates
├── .agent/                       # Rules for AI agents (AGENT.md, reference/)
└── .github/
    └── instructions/             # README templates
```

## Code Organization

### Common Directory Structure

```text
infrastructure/common/
├── aspects/          # CDK aspects
├── constants/        # Shared constants
├── constructs/       # Reusable constructs
├── helpers/          # Helper functions (cdk-nag, deployment validation, ...)
├── parameters/       # Shared environment definitions
├── test-helpers/     # Shared test utilities
└── types/            # Shared TypeScript types (index.ts: barrel exports)
```

### Workspace Structure

```text
infrastructure/workspaces/<architecture-name>/
├── bin/              # CDK app entry point
├── lib/
│   ├── stacks/      # Stack definitions
│   ├── constructs/  # Architecture-specific constructs
│   └── types/       # Architecture-specific types
├── parameters/       # Environment parameters
│   ├── dev-params.ts
│   ├── prod-params.ts
│   └── environments.ts
├── test/
│   ├── snapshot/    # Snapshot tests
│   └── unit/        # Unit tests
├── README.md         # English documentation
└── README.ja.md      # Japanese documentation
```

## Naming Conventions

1. **Files**: kebab-case — `vpc-basics-stack.ts`, `dev-params.ts`
2. **Classes/Interfaces**: PascalCase — `VpcBasicsStack`, `EnvParams`
3. **Variables/Functions**: camelCase — `createVpc()`, `vpcConfig`
4. **Constants**: UPPER_SNAKE_CASE — `DEFAULT_CIDR`, `MAX_AZS`

> More detailed, project-agnostic naming/design conventions (Stack分割方針, Construct粒度, SSM出力パターン等) live in the `cdk-ts-dev-guide` skill — use that for design questions, use this file only for this repo's directory layout.

## TypeScript Configuration

### Path Mappings

Use `@common/*` for shared code:

```typescript
import { VpcConstruct } from '@common/constructs/vpc/vpc';
import { Environment } from '@common/parameters/environments';
```

In workspace code, use relative-from-root aliases:

```typescript
import { VpcBasicsStack } from 'lib/stacks/vpc-basics-stack';
import { devParams } from 'parameters/dev-params';
import { loadCdkContext } from '@common/test-helpers/test-context';
```

### Type Safety

- All constructs must have proper TypeScript types
- Use interfaces for configuration objects
- Avoid `any` type
- Export types from `@common/types`
