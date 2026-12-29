# New Architecture Workflow

Detailed reference for `.agent/AGENT.md` — read this when creating a new architecture workspace or contributing to an existing one.

## 1. Creating a New Architecture

**Always scaffold with `scripts/add-usecase.sh` — do not hand-create the workspace directory.** It runs `cdk init app --language typescript` under `infrastructure/workspaces/<architecture-name>`, removes the per-workspace `aws-cdk` devDependency (hoisted at the `infrastructure/` root instead), lays out `lib/{aspects,constructs,stacks,stages,types}` and `parameters/`, copies `templates/init-workspace/`, renames the generated stack/stage/app files from the `Template*` placeholder to `<ArchitectureName>*`, and appends the standard test/lint/deploy scripts to `package.json` (via `scripts/add-scripts.js`) and empty context to `cdk.json`. If the target directory already exists it no-ops instead of overwriting.

```bash
# 1. Scaffold the workspace (from repo root)
./scripts/add-usecase.sh <architecture-name>

# 2. Update cdk.json's project name and fill in parameters/*.ts (EnvParams)
# For CDK design/Construct分割/命名規約の判断に迷ったら cdk-ts-dev-guide スキルを参照
# Reuse/extend shared constructs under infrastructure/common/constructs before writing new ones

# 3. Implement architecture (bin -> lib/stages -> lib/stacks -> lib/constructs)

# 4. Write tests (snapshot + unit, CDK Nag compliance for level 300+)
# cdk-testing スキルの規則に従う。テスト作成は test-writer サブエージェントの起動を検討
npm test -w workspaces/<architecture-name>

# 4b. Validate the synthesized templates (construct validation + policy rules)
npm run validate -w workspaces/<architecture-name>

# 5. Create documentation (English + Japanese)
# Use .github/instructions/readme-template.md as guide — see reference/documentation-standards.md

# 6. Create the architecture diagram (MANDATORY: use the aws-icon-diagram skill; never hand-write the SVG)
# aws-icon-diagram スキルで <architecture-name>/overview.drawio.svg を作成

# 7. If cdk deploy alone can't prove the pattern is actually working, add an
# operational check script at the workspace root (not npm-wired; run directly).
# Needed for patterns with an async/cross-region process that only "works" after
# something else runs — replication, scheduled jobs, cross-region copy, eventual
# consistency — where a clean deploy doesn't prove the pattern is functioning.
# Not needed for a straightforward request/response pattern (e.g. API Gateway ->
# Lambda) where the CDK-emitted CfnOutput is enough to verify by hand.
# Reference implementations (parse_args/validate_args/check_requirements/
# verify_credentials -> main() structure, --project/--env flags, aws_cmd() wrapper
# taking --region per call, print_message() color helper):
#   - infrastructure/workspaces/ecr-cross-region-replication/test-replication.sh
#   - infrastructure/workspaces/aws-backup-cross-region/check-backup-status.sh
# Document it in README.md/README.ja.md: Key Components, Prerequisites (if it
# needs jq/docker/etc.), the relevant WAF pillar row (usually Operational
# Excellence), and as the first troubleshooting step for symptoms it can diagnose.

# 8. Register the architecture in pages/patterns.json
# Add a new entry (id, title, description, image, tags, link, difficulty, level, date, articles)

# 9. Draft a dev.to article (location and format: section 3)
```

## 2. Registering in `pages/patterns.json`

**New architectures must be added to `pages/patterns.json`.** This file drives the public pattern listing page and is not auto-generated.

Add one object per architecture with the following fields:

```json
{
  "id": "<architecture-name>",
  "categories": ["<id from pages/categories.json>"],
  "title": "<Human-readable title>",
  "description": "<1-2 sentence summary>",
  "image": "<architecture-name>/overview.drawio.svg",
  "tags": ["CDK", "TypeScript", "..."],
  "link": "<architecture-name>",
  "difficulty": "beginner | intermediate | advanced",
  "level": 100 | 200 | 300 | 400,
  "date": "YYYY-MM-DD",
  "articles": {}
}
```

- `id` / `link` must match the workspace directory name under `workspaces/`.
- `categories` needs at least one ID from `pages/categories.json`. Run `node scripts/check-patterns.js` after editing.
- `level` must match the AWS official classification used in the README.
- `date` is the completion/publication date.
- `articles` may be left as `{}` or include a `devto` URL if a companion article exists.

### Draft patterns (`"draft": true`)

**If an architecture has not been deploy-verified with a real `cdk deploy`
(and, where relevant, an operational check confirming it actually works),
add its `pages/patterns.json` entry with `"draft": true`.** This applies to
every new architecture at the point it's registered — code review / snapshot
tests / CDK Nag passing is not the same as a confirmed deploy. To list
the current drafts, run `grep -n '"draft": true' pages/patterns.json`.

**When an architecture is later deploy-verified, remove `"draft": true` from
its entry.** The Pages workflow (`.github/workflows/pages.yml`) runs
`node scripts/generate-rss.js` on every deploy and publishes the resulting
`rss.xml` from every non-draft entry in `pages/patterns.json`. `rss.xml` is
git-ignored; do not commit it. Run the script locally only to preview the feed.

## 3. Drafting a dev.to Article

**Whenever a new implementation or new architecture is requested, also create a draft dev.to article.** Articles live in a separate repository, which the maintainer checks out at `.tmp/dev-to-contents/`:

| Environment | Where to write the draft |
| ----------- | ------------------------ |
| `.tmp/dev-to-contents/` exists | `.tmp/dev-to-contents/articles/aws-cdk-100-drillexercises/exercises/` |
| It does not exist | `docs/.tmp/`; include the text in the final report if the environment is temporary |

Both `.tmp/` and `docs/.tmp/` are Git-ignored here, so a draft is never part of a pull request to this repository.

- File naming: in the article repository, follow the numbering of the existing files. In `docs/.tmp/`, use `NN-<architecture-name>-en.md` (and `-ja.md` for a Japanese draft).
- Use the existing articles as the format reference: front matter (`title`, `published: false`, `description`, `tags`, `cover_image`, `canonical_url`, `organization_id`, `id`, `date`) followed by an Introduction, Architecture Overview, and implementation walkthrough sections.
- In the article repository, work on a branch and open a pull request: a push to its `main` branch syncs the articles to dev.to.
- Keep `published: false` in the front matter — publishing to dev.to is a manual, separate step for the repository owner, never automatic.
- This draft is in addition to, not a replacement for, `README.md` / `README.ja.md`.

## 4. Testing / Lint / Build / Deploy Commands

Run these in `infrastructure/`.

```bash
# Testing
npm test -w workspaces/<architecture-name>
npm run test:snapshot -w workspaces/<architecture-name>
npm test -w workspaces/<architecture-name> -- test/unit
npm run test:snapshot -w workspaces/<architecture-name> -- -u   # update snapshots
npm test -w workspaces/<architecture-name> -- --coverage

# Lint
npm run lint -w workspaces/<architecture-name>
npm run lint:fix -w workspaces/<architecture-name>

# Build / Synth / Validate / Deploy / Destroy
# The scripts read PROJECT and ENV and use the AWS profile "${PROJECT}-${ENV}"
export PROJECT=<project-name> ENV=<environment>
npm run build -w workspaces/<architecture-name>
npm run synth -w workspaces/<architecture-name>
npm run validate -w workspaces/<architecture-name>   # cdk validate: construct validation + policy rules on the synthesized templates
npm run stage:deploy:all -w workspaces/<architecture-name>
npm run stage:destroy:all -w workspaces/<architecture-name>
```

## 5. Contribution Checklists

### Before Starting

- [ ] Review existing architectures for patterns
- [ ] Check `.github/instructions/` for templates
- [ ] Understand target AWS level (100/200/300/400)

### Implementation

- [ ] Create workspace structure
- [ ] Implement infrastructure code
- [ ] Write comprehensive tests (snapshot + unit)
- [ ] `npm run validate` passes (`cdk validate` — construct validation + policy rules)
- [ ] Document in README.md and README.ja.md
- [ ] Validate with CDK Nag
- [ ] If needed, add an operational check script at the workspace root for patterns where `cdk deploy` alone can't prove things are working (see workflow step 7 above)
- [ ] Add an entry to `pages/patterns.json` — `"draft": true` unless this architecture has been deploy-verified (see "Draft patterns" above)
- [ ] Draft a dev.to article (see section 3)

### Quality Checks

- [ ] All tests passing
- [ ] `npm run validate` passes (`cdk validate`)
- [ ] No linting errors
- [ ] README follows template structure
- [ ] Cost estimates included
- [ ] Security best practices documented
- [ ] Well-Architected alignment shown
- [ ] `pages/patterns.json` entry present and valid (id/link match the workspace name, level matches README)
- [ ] dev.to draft(s) present with `published: false`

### Review Checklist

- [ ] Code follows repository conventions
- [ ] Types properly defined and exported
- [ ] Tests cover key scenarios
- [ ] Documentation is complete (EN + JA)
- [ ] No hardcoded values (use parameters)
- [ ] CDK Nag validation passes
- [ ] `pages/patterns.json` updated for the new architecture
- [ ] dev.to draft article created

> The final required check — `pages/patterns.json` entry, README EN+JA, dev.to draft — is repeated in `.agent/AGENT.md` under "Post-Task Verification" because it is the most commonly missed step.
