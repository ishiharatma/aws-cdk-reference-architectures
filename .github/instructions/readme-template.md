# CDK Reference Architecture README Template Instructions

> **Purpose**: This document provides comprehensive instructions for creating high-quality README documentation for AWS CDK reference architectures targeting various skill levels (100-400).

## 📋 Target Audience and Levels

### AWS Official Level Classification

AWS uses the following level definitions for technical content:

- **Level 100 (Foundational)**: Overview of AWS services
  - Explains what services are and their basic use cases
  - Target: AWS beginners, no prior knowledge required
  - Example: "What is VPC?", "Introduction to NAT Gateway"
  
- **Level 200 (Intermediate)**: Best practices and service features
  - Assumes foundational knowledge of the topic
  - Explains best practices and service features
  - Target: Users with basic AWS experience
  - Example: "How to configure VPC with NAT Gateway", "VPC Endpoint setup"
  
- **Level 300 (Advanced)**: Detailed explanation of topics
  - Deep dive into topic details
  - Explains design decisions, trade-offs, and rationale
  - Quantifies cost impact and security implications
  - Target: Experienced AWS users and architects
  - Example: "VPC Architecture Design Decisions", "Why NAT Gateway vs NAT Instance with cost analysis"
  
- **Level 400 (Expert)**: Multi-service architecture implementation
  - How technology works across multiple services and architectures
  - Complex, large-scale implementations
  - Custom solutions and advanced patterns
  - Target: AWS experts and solution architects
  - Example: "Multi-region Global Architecture", "Custom Network Solutions at Scale"

### Level Determination Guidelines

Use these criteria to determine the appropriate level:

#### Level 100 Indicators
- Explains service overview and basic concepts
- No prerequisites required
- Simple, single-service examples
- Basic configuration only

#### Level 200 Indicators
- Assumes topic foundational knowledge
- Explains best practices application
- Service features configuration
- Basic multi-AZ setup
- Standard patterns

#### Level 300 Indicators
- **Detailed design decision explanations** (not just what, but why)
- **Trade-off analysis** for architectural choices
- **Quantified cost impact** with specific calculations
- **Security best practices with implementation details**
- **Comprehensive testing strategy**
- **Well-Architected Framework alignment** with detailed mapping
- Multiple AWS services working together with clear rationale

#### Level 400 Indicators
- Multi-region, global architectures
- Custom protocol implementations
- Advanced automation and orchestration
- Highly specialized, complex solutions
- Deep technical implementation details across many services

## 🎯 Documentation Goals

1. **Educational**: Explain not just "what" but "why" - design decisions, trade-offs, and rationale
2. **Practical**: Provide step-by-step deployment and customization guides
3. **Comprehensive**: Cover architecture, cost, security, testing, and troubleshooting
4. **Reference Quality**: Serve as a template for similar implementations

## 📖 Required Sections

### 1. Header Section

```markdown
# [Architecture Name] — [One-line description of what it builds]

*Read this in other languages:* [![🇯🇵 日本語](https://img.shields.io/badge/%F0%9F%87%AF%F0%9F%87%B5-日本語-white)](./README.ja.md) [![🇺🇸 English](https://img.shields.io/badge/%F0%9F%87%BA%F0%9F%87%B8-English-white)](./README.md)

![Level [100|200|300|400]](https://img.shields.io/badge/Level-[100|200|300|400]-[color]?style=flat-square)

## Introduction

[2-3 sentences: what this reference implementation is and the key AWS services it wires together]

This architecture demonstrates:

- [Notable pattern or decision 1]
- [Notable pattern or decision 2]
- [Notable pattern or decision 3]
```

**Level badge colors** (pick by level, not a fixed default):

| Level | Color |
|---|---|
| 100 | `green` |
| 200 | `blue` |
| 300 | `orange` |
| 400 | `red` |

**Guidelines**:
- Clear, concise title — name the pattern, not just the services (`CICD-CloudFront-S3` rather than `S3 and CloudFront Reference Architecture`)
- Language badges for bilingual support
- **Level indicator is a shields.io badge, not a blockquote line** — see [`cicd-cloudfront-s3/README.md`](../../infrastructure/workspaces/cicd-cloudfront-s3/README.md) and [`cicd-codecommit-cross-account/README.md`](../../infrastructure/workspaces/cicd-codecommit-cross-account/README.md) for the reference shape of this whole template
- A short "this architecture demonstrates" bullet list up front gives a skimmable summary before the reader commits to the rest of the document

**Level Selection Tips**:
- If explaining **design decisions and trade-offs** → Level 300
- If explaining **how to configure** best practices → Level 200
- If explaining **what services are** → Level 100
- If implementing **complex multi-service solutions** → Level 400

### 2. Table of Contents

```markdown
## 📑 Table of Contents

- [Architecture Overview](#architecture-overview)
- [Design Decisions & Best Practices](#design-decisions--best-practices)
- [Cost Optimization](#cost-optimization)
- [Security Considerations](#security-considerations)
- [Prerequisites](#prerequisites)
- [Deployment Guide](#deployment-guide)
- [Testing Strategy](#testing-strategy)
- [Customization](#customization)
- [Troubleshooting](#troubleshooting)
- [References](#references)
```

### 3. Architecture Overview

**Required Content**:
- Architecture diagram reference
- List of key components with brief descriptions
- Architecture characteristics table

```markdown
## 🏗️ Architecture Overview

![Architecture Diagram](overview.drawio.svg)

### Key Components

[Bulleted list of major AWS services and their roles]

### Architecture Characteristics

| Characteristic | Value | Rationale |
|---------------|-------|-----------|
| Availability | [Multi-AZ/Single-AZ] | [Why this choice] |
| Scalability | [Details] | [Design approach] |
| Security | [Approach] | [Security strategy] |
| Cost | [Optimization approach] | [Cost considerations] |
```

### 4. Design Decisions & Best Practices

**Critical Section**: This is where Level 300 content differentiates itself.

**Structure for Each Decision**:
```markdown
### [N]. [Decision Topic]

**Decision**: [What was decided]

**Rationale**:
- ✅ [Benefit 1]
- ✅ [Benefit 2]
- ✅ [Benefit 3]

**Trade-offs**:
- ❌ [Drawback 1]
- ❌ [Drawback 2]

**Environment-Specific Configuration**:
```typescript
// [Code example showing configuration]
```

**Cost Impact** (if applicable):
[Specific cost details or savings]
```

**Must Include**:
1. **Service Selection Decisions**: Why managed service X vs self-managed Y
2. **Network Architecture**: CIDR allocation, subnet strategy
3. **Cost Optimization Techniques**: Specific services/features used and their impact
4. **Security Approach**: How defense-in-depth is implemented
5. **Well-Architected Alignment Table** — numbered item 5 as shown, i.e. the **last subsection inside** `## Design Decisions & Best Practices` (`### 5. Well-Architected Framework Alignment` or similar numbering). **Do not** promote it to its own top-level `##` section or give it a dedicated Table of Contents entry — it is a compact, one-row-per-pillar summary, not a section with its own narrative. See [`cicd-cloudfront-s3/README.md`](../../infrastructure/workspaces/cicd-cloudfront-s3/README.md)'s "5. Well-Architected Framework Alignment" for the correct scale and placement.

```markdown
| Pillar | Implementation |
|--------|---------------|
| **Operational Excellence** | [How this is addressed] |
| **Security** | [How this is addressed] |
| **Reliability** | [How this is addressed] |
| **Performance Efficiency** | [How this is addressed] |
| **Cost Optimization** | [How this is addressed] |
| **Sustainability** | [How this is addressed] |
```

### 5. Cost Optimization

**Required Content**:
- Detailed cost breakdown by environment (Dev/Prod)
- Specific monthly cost estimates for each component
- Cost optimization strategies with quantified savings

```markdown
## 💰 Cost Optimization

### Estimated Monthly Costs ([Region])

#### Development Environment
```
[Service 1]:          $XX.XX  ([details])
[Service 2]:          $XX.XX  ([details])
[Free services]:      Free
-------------------------------------------
Total (Dev):          ~$XXX/month
```

#### Production Environment
```
[Similar breakdown for production]
```

### Cost Optimization Strategies

1. **[Strategy 1]**
   - Saves: $XXX-XXX/month
   - [How it saves money]

2. **[Strategy 2]**
   - [Details]
```

**Guidelines**:
- Use actual AWS pricing (specify region)
- Show calculations (e.g., "730 hours × $X.XX/hour")
- Include realistic usage estimates
- Provide specific savings amounts

### 6. Security Considerations

**Required Content**:
- Network security approach
- Security best practices implemented (checklist)
- CDK Nag compliance mention

```markdown
## 🔒 Security Considerations

### Network Security

1. **[Security Aspect 1]**
   - [Implementation details]
   
2. **[Security Aspect 2]**
   - [Implementation details]

### Security Best Practices Implemented

- ✅ [Practice 1]
- ✅ [Practice 2]
- ✅ [Practice 3]

### CDK Nag Compliance

[How to run security validation]
```

### 7. Prerequisites

**Required Content**:
- Software requirements with versions
- AWS prerequisites
- Required IAM permissions (list of services/actions)

```markdown
## 📋 Prerequisites

- AWS Account with appropriate permissions
- AWS CLI v2.x installed and configured
- Node.js [version] or later
- AWS CDK 2.x
- Git

### Required IAM Permissions

The deploying user/role needs permissions to create:
- [Service 1] ([specific resources])
- [Service 2] ([specific resources])
```

### 8. Deployment Guide

**Required Content**:
- Step-by-step instructions with commands
- Environment configuration examples
- Verification commands

```markdown
## 🚀 Deployment Guide

### 1. Clone and Setup

```bash
# [Commands with comments]
```

### 2. Configure Environment Parameters

[Configuration instructions with code examples]

### 3. Deploy

```bash
# [Deployment commands with comments]
```

### 4. Verify Deployment

```bash
# [Verification commands]
```
```

### 9. Testing Strategy

**Required Content**:
- Test structure overview
- Types of tests (snapshot, unit)
- How to run tests
- CI/CD integration example

```markdown
## 🧪 Testing Strategy

### Test Structure

```
test/
├── snapshot/          # [Purpose]
│   └── [files]
└── unit/             # [Purpose]
    └── [files]
```

### 1. Snapshot Tests

**Purpose**: [Why these tests exist]

```bash
# [Commands]
```

### 2. Unit Tests

**Purpose**: [Why these tests exist]

**Test Categories** ([N] tests):
- ✅ [Category 1] ([N] tests)
- ✅ [Category 2] ([N] tests)

### CI/CD Integration

[Example workflow]
```

### 10. Customization

**Required Content**:
- Common customization scenarios with code examples
- Parameters that users might want to change

```markdown
## ⚙️ Customization

### [Customization 1]

```typescript
// [Code example]
```

### [Customization 2]

[Similar structure]
```

### 11. Troubleshooting

**Required Content**:
- Common issues with symptoms and solutions
- Diagnostic commands

```markdown
## 🔧 Troubleshooting

### Issue: [Problem Name]

**Symptoms**: [What users will see]

**Solutions**:
1. [Solution step 1]
2. [Solution step 2]

```bash
# [Diagnostic commands]
```
```

### 12. References

**Required Content**:
- AWS official documentation links
- Well-Architected Framework links
- CDK documentation links
- Related architectures in the repo

```markdown
## 📚 References

### AWS Documentation
- [Service 1 Documentation](URL)
- [Service 2 Documentation](URL)

### AWS Well-Architected
- [Relevant Lens/Pillar](URL)

### AWS CDK
- [CDK Module](URL)
- [CDK Best Practices](URL)

### Related Architectures
- [Related Architecture 1](../path/) (Brief description)
```

### 13. Footer

```markdown
## 📄 License

This project is licensed under the MIT License - see the [LICENSE](../../LICENSE) file for details.

## 👥 Contributing

Contributions are welcome! Please read [CONTRIBUTING.md](../../CONTRIBUTING.md) for details.

## 🏆 About This Reference Architecture

This reference architecture demonstrates AWS CDK best practices for building production-ready infrastructure.

**Target Level**: [100|200|300|400] ([Foundational|Intermediate|Advanced|Expert])

---

**Note**: This is a reference implementation. Always review and customize according to your specific requirements and organizational policies before deploying to production.
```

## 🎨 Writing Style Guidelines

### General Principles

1. **Clarity over Brevity**: Explain thoroughly but concisely
2. **Code Examples**: Include actual, working code snippets
3. **Visual Aids**: Use tables, diagrams, and formatted code blocks
4. **Actionable Content**: Every section should enable the reader to do something
5. **Bilingual**: Maintain parallel structure in English and Japanese versions

### Technical Writing Best Practices

1. **Use Active Voice**: "Deploy the stack" not "The stack should be deployed"
2. **Be Specific**: "$32.40/month" not "around $30"
3. **Show, Don't Just Tell**: Include code examples and commands
4. **Explain Trade-offs**: Every architectural decision has pros and cons
5. **Quantify When Possible**: "Saves $90-900/month" not "reduces costs"

### Code Examples

- Always include comments explaining what the code does
- Use TypeScript for CDK examples
- Show both the pattern and a concrete example
- Include environment-specific variations when relevant

### Cost Information

- Specify region for pricing (costs vary by region)
- Use current AWS pricing
- Show calculations explicitly
- Include realistic usage estimates
- Separate dev and prod environments

### Security Content

- Reference Well-Architected Framework
- Include specific implementation details
- Provide validation commands
- Mention compliance tools (CDK Nag)

## 📝 Japanese Version Guidelines

### README.ja.md Specific Considerations

1. **Parallel Structure**: Match section order and content depth
2. **Technical Terms**: 
   - Use English for AWS service names: "NAT Gateway", "VPC", "S3"
   - Use Japanese for general concepts: "高可用性" (high availability)
   - Code and commands remain in English
3. **Natural Translation**: Don't translate literally - adapt for Japanese readers
4. **Consistent Terminology**: Maintain glossary of technical terms

### Common Technical Terms

| English | Japanese |
|---------|----------|
| High Availability | 高可用性 |
| Cost Optimization | コスト最適化 |
| Security | セキュリティ |
| Deployment | デプロイメント |
| Best Practice | ベストプラクティス |
| Trade-off | トレードオフ |
| Architecture | アーキテクチャ |
| Reference Implementation | リファレンス実装 |

## ✅ Quality Checklist

Before finalizing documentation, verify:

### Content Completeness
- [ ] All 13 required sections present
- [ ] Architecture diagram referenced
- [ ] Code examples tested and working
- [ ] Cost calculations reviewed
- [ ] Links verified and working

### Technical Accuracy
- [ ] AWS service names correct
- [ ] Pricing information current
- [ ] Commands tested
- [ ] Configuration examples valid
- [ ] Security recommendations follow current best practices

### Level 300 Criteria (Advanced)
- [ ] Design rationale explained (not just what, but why)
- [ ] Trade-offs documented with analysis
- [ ] Cost impact quantified with specific calculations
- [ ] Well-Architected alignment shown with detailed mapping, embedded as the last subsection of Design Decisions (not a standalone top-level section)
- [ ] Multiple environment configurations shown
- [ ] Testing strategy comprehensive (snapshot + unit tests)
- [ ] Security implementation details provided

### Level Determination
- [ ] Content depth matches AWS official level definition
- [ ] Complexity matches target level (100/200/300/400)
- [ ] Prerequisites appropriate for level
- [ ] Documentation depth matches level expectations
- [ ] If explaining WHY (design decisions) → Level 300
- [ ] If explaining HOW (configuration) → Level 200
- [ ] If explaining WHAT (service overview) → Level 100

### Bilingual Quality
- [ ] English version complete
- [ ] Japanese version complete
- [ ] Technical terms consistent
- [ ] Both versions have parallel structure
- [ ] Code examples identical in both

### Usability
- [ ] Reader can deploy without external help
- [ ] Common issues addressed in troubleshooting
- [ ] Customization examples provided
- [ ] Prerequisites clearly stated

## 🔄 Maintenance

### When to Update Documentation

1. **AWS Service Changes**: New features, deprecated services, pricing changes
2. **CDK Updates**: Major version changes, new patterns
3. **Security Updates**: New best practices, vulnerabilities addressed
4. **Cost Changes**: AWS pricing updates (quarterly review recommended)
5. **User Feedback**: Common questions or issues discovered

### Version History

Consider adding a changelog section for significant documentation updates:

```markdown
## Changelog

### 2024-XX-XX
- Initial release
- Based on CDK v2.x
- Pricing as of [date] for [region]
```

## 📚 Examples to Reference

### Good Examples in This Repository

- [`infrastructure/workspaces/cicd-cloudfront-s3/README.md`](../../infrastructure/workspaces/cicd-cloudfront-s3/README.md) — the reference shape this template is modeled on: badge-style Level, a compact embedded Well-Architected table, a real cost table, and a Troubleshooting section with actual symptoms/solutions
- [`infrastructure/workspaces/cicd-codecommit-cross-account/README.md`](../../infrastructure/workspaces/cicd-codecommit-cross-account/README.md) — the same shape applied to a more complex, multi-account architecture

### External Reference

- [AWS Well-Architected Labs](https://wellarchitectedlabs.com/)
- [AWS Solutions Library](https://aws.amazon.com/solutions/)
- [CDK Patterns](https://cdkpatterns.com/)

## 🎯 Success Criteria

A successful README should enable a reader to:

1. ✅ Understand the architecture and its design decisions
2. ✅ Estimate costs before deployment
3. ✅ Deploy the solution to their AWS account
4. ✅ Customize the implementation for their needs
5. ✅ Troubleshoot common issues
6. ✅ Understand security implications
7. ✅ Validate the deployment through testing
8. ✅ Make informed decisions about using this architecture
9. ✅ Assess if the complexity level matches their skill level

---

**Last Updated**: 2024-11-10  
**Template Version**: 1.0  
**CDK Version**: 2.x  
**Target Audience**: AWS developers and architects at various skill levels (100-400)
