# AWS CDK Reference Architectures - AGENT Instructions

This is the always-loaded core. Detailed workflows, templates, and command lists live under `.agent/reference/` and are read on demand — follow the pointers below when a task needs them.

## 📋 Repository Overview

Production-ready AWS CDK reference architectures demonstrating AWS infrastructure best practices via Infrastructure as Code.

Directory layout, code organization, naming conventions, TypeScript path aliases: see [reference/repository-structure.md](reference/repository-structure.md).

## 🎯 Project Goals

1. **Educational**: Provide detailed explanations of design decisions, not just implementations
2. **Production-Ready**: All architectures follow AWS Well-Architected Framework
3. **Testable**: Comprehensive testing with snapshot and unit tests
4. **Maintainable**: Clear code structure with reusable components
5. **Multilingual**: Documentation in both English and Japanese

## 🏗️ Architecture Principles

- **Level-Based Content**: 100 (service overview) / 200 (best practices) / 300 (detailed design decisions) / 400 (multi-service expert). See `.github/instructions/readme-template.md`.
- **Well-Architected Framework**: every architecture must address all six pillars (Operational Excellence, Security, Reliability, Performance Efficiency, Cost Optimization, Sustainability).
- **Environment-Specific Parameters**: use the `EnvParams` pattern under `parameters/<env>-params.ts` for env separation, not CloudFormation parameters or `cdk.json` context.

## 💻 Code Style

**All code comments must be written in English** (inline, block, JSDoc, error messages) — this keeps the codebase accessible to the global developer community. Documentation files (README) may be multilingual; code comments must not be.

For CDK design (Stack/Construct分割方針, 命名規約, パラメータ管理) and test implementation patterns (unit / snapshot / validation / compliance), use the **`cdk-ts-dev-guide`** and **`cdk-testing`** skills — they hold detailed, project-agnostic, actively-maintained patterns and are loaded on demand rather than duplicated here. For test-writing tasks specifically, consider launching the **`test-writer`** subagent. For architecture diagrams (`overview.drawio.svg`), use the **`aws-icon-diagram`** skill. For deploying a new or `draft:true` architecture against real AWS and confirming it actually works (not just `cdk synth`/snapshot tests), use the **`deploy-verification`** skill. When a session produces non-obvious, reusable knowledge (a debugging technique, workaround, or project-specific pattern not documented elsewhere), use the **`claudeception`** skill to extract *procedures* into a skill, and the **`knowledge-keeper`** skill to write verified, reusable *facts* about AWS/CDK behavior into `docs/knowledge/`.

Only the rules (`.agent/AGENT.md`, `.agent/reference/`, `.claude/CLAUDE.md`, the README templates) are tracked in git. Skills and plugins are not, so a fresh clone or a cloud session may not have them. **If a skill named here is unavailable**, follow the rules in this file, `.agent/reference/` and `docs/knowledge/` (for deploy verification: `docs/knowledge/deploy-verification-workflow.md`), and name the missing skill in the final report. Anything meant to survive across clones belongs in `docs/knowledge/`, not only in a local skill.

## 🔒 Security Essentials

- Validate every stack with CDK Nag (`AwsSolutionsChecks`) — detailed test patterns live in the `cdk-testing` skill.
- Restrict the default security group: `"@aws-cdk/core:restrictDefaultSecurityGroup": true` in `cdk.json`.
- Never commit secrets or credentials; use Secrets Manager / Parameter Store / env vars.
- IAM: least privilege, prefer managed policies, document permissions in the README.

## 🧪 Minimum Test Coverage

Each architecture needs at least 2 snapshot tests (full template + resource count) and unit tests covering core resources/properties/relationships/configuration. CDK Nag compliance tests are recommended for Level 300+. Implementation patterns: `cdk-testing` skill.

## 🔧 Development Workflow

New architecture creation steps, `pages/patterns.json` registration format, dev.to draft article requirements, and lint/build/deploy commands: see [reference/new-architecture-workflow.md](reference/new-architecture-workflow.md).

## 📚 Documentation Standards

README structure (EN+JA), Level 300 quality bar, cost documentation format, multilingual terminology: see [reference/documentation-standards.md](reference/documentation-standards.md).

## 📝 Commands & Resources

NPM workspace commands, env vars, internal/external learning resources: see [reference/quick-reference.md](reference/quick-reference.md).

## 🚦 New Architecture: Mandatory Procedure (do not substitute or skip)

Every step below is required. Judging a step "unnecessary", "too costly", or replacing it with a hand-made alternative is not allowed; if one truly cannot be done, say so explicitly in the final report.

1. **Scaffold with `./scripts/add-usecase.sh <architecture-name>`** — never hand-create the workspace directory.
2. **Diagram with real AWS icons (`aws-icon-diagram`)** — `overview.drawio.svg` must be produced with the `aws-icon-diagram` skill. If it is missing from the Skill tool's list, look for `.agent/plugins/aws-icon-diagram/SKILL.md` or `.agent/skills/aws-icon-diagram/SKILL.md`, **read it directly and follow it** (extract real AWS4 icons, use `examples/generate_diagram.py`, render to PNG and check by eye, validate the file). A hand-written SVG is not acceptable. If neither file exists (they are not tracked in git), leave the diagram out and report it as an open item.
3. Tests (snapshot + unit, CDK Nag for Level 300+), EN+JA README, `pages/patterns.json`, dev.to draft (location: [reference/new-architecture-workflow.md](reference/new-architecture-workflow.md), section 3).
4. Deploy-verify with the profile given by the user (`deploy-verification` skill), then destroy the stack (without AWS access, keep `"draft": true` in `pages/patterns.json` and report it); add `test-api.sh`-style operational check where the pattern needs one.
5. Record verified, reusable facts with `knowledge-keeper` in `docs/knowledge/`.

## ✅ Post-Task Verification (Required)

**Before reporting a new-implementation or new-architecture task as complete, explicitly re-check:**

- [ ] Does `pages/patterns.json` contain an entry for this architecture?
- [ ] Do `README.md` and `README.ja.md` both exist in the workspace and cover identical sections?
- [ ] Is `overview.drawio.svg` an `aws-icon-diagram` product (real AWS4 icons, official AWS Cloud frame, draw.io-editable)?
- [ ] Is there a dev.to draft article (`published: false`) about this work, in `.tmp/dev-to-contents/articles/aws-cdk-100-drillexercises/exercises/` or, without that checkout, in `docs/.tmp/`?

If any of these is missing, add it before finishing — do not report the task as done. If one cannot be done in the current environment, list it as an open item.

## 🏆 Success Criteria

A successful architecture implementation follows the Well-Architected Framework, has comprehensive tests (snapshot + unit), includes EN+JA docs that explain design rationale (not just what was built), quantifies cost impact, documents security considerations, passes CDK Nag validation, uses environment-specific parameters, and matches its declared AWS level (100/200/300/400).

---

## 📖 Project Context & Knowledge Base

### `.project-context.md` (Local Development Reference, Git-ignored, repo root)

Accumulated project knowledge: development history, technical decisions, completed architectures, patterns, common commands, lessons learned.

This file exists only in the maintainer's checkout; skip this section when it is absent.

**Read** it at the start of a work session to understand background and current state.

**Update** it when: completing a new architecture, making a significant technical decision, discovering a new pattern/best practice, solving a unique problem, adding a tool/workflow, or establishing a new design principle. Keep updates concise, dated, and focused on WHY. Update format examples: [reference/project-context-examples.md](reference/project-context-examples.md).

**Note**: `.project-context.md` is Git-ignored — a personal/team reference, not part of the repository proper.

---

**Last Updated**: 2026-12-29
**Repository Owner**: ishiharatma
**Primary Language**: TypeScript
**Target Audience**: AWS developers and architects at various skill levels
