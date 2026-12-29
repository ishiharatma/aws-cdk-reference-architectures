# .project-context.md Update Examples

Detailed reference for `.agent/AGENT.md` — read this when updating the repository's local `.project-context.md` knowledge base. That file is Git-ignored and exists only in the maintainer's checkout.

## Update Guidelines

1. **Keep it Concise**: focus on key insights, not exhaustive details
2. **Structure Matters**: maintain the existing section organization
3. **Date Important Changes**: add dates to major updates
4. **Link to Details**: reference detailed docs rather than duplicating
5. **Highlight Rationale**: emphasize WHY decisions were made

## Example Update Scenarios

### Scenario 1: New Architecture Completed

```markdown
### 2. vpc-with-natinstance (Level 300)

**構成**:
- マルチAZ VPC、NAT Instance (t3.nano)、Auto Recovery
- NAT Gatewayとのコスト比較: ~$32/月 vs ~$10/月

**主要な学び**:
- NAT Instance選択時のトレードオフ（コスト vs 運用負荷）
- Auto Recoveryによる可用性確保
```

### Scenario 2: New Pattern Discovered

```markdown
## メモ & Tips

### カスタムConstructのテストパターン
- 空のStackにConstructを追加してテスト
- 再利用性が高いConstructのみ個別テスト実施
- Stack統合テストとの重複を避ける
```

### Scenario 3: Tool/Workflow Added

````markdown
## よく使うコマンド

### CDK Diff
```bash
# 変更差分を確認してからデプロイ
npm run diff -- --project=<project-name> --env=<environment>
```
````

## Integration with Development Workflow

```bash
# Start of session: Read context
cat .project-context.md

# During development: Refer to patterns and decisions
grep -A 5 "NAT Gateway" .project-context.md

# End of session: Update with new learnings
# Edit .project-context.md to add new insights
```

**Note**: This file is Git-ignored to keep it as a personal/team reference without cluttering the repository. Consider sharing key insights through official documentation when they become established patterns.
