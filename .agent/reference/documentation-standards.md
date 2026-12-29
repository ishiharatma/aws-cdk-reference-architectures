# Documentation Standards

Detailed reference for `.agent/AGENT.md` — read this when writing or reviewing README.md / README.ja.md.

## README Structure

Every architecture workspace must have both an English `README.md` and Japanese `README.ja.md`.

**Required Sections** (see `.github/instructions/readme-template.md`):

1. Header with level indicator
2. Table of Contents
3. Architecture Overview
4. Design Decisions & Best Practices
5. Cost Optimization
6. Security Considerations
7. Prerequisites
8. Deployment Guide
9. Testing Strategy
10. Customization
11. Troubleshooting
12. References
13. Footer

## Documentation Quality Standards

### Level 300 Requirements

- Explain WHY decisions were made, not just WHAT was implemented
- Document trade-offs with pros/cons
- Quantify cost impact with specific calculations
- Provide detailed security implementation
- Include comprehensive testing strategy
- Map to Well-Architected Framework pillars

### Code Examples

- Always include TypeScript code blocks
- Add comments explaining the purpose
- Show both pattern and concrete example
- Include environment-specific variations

## Cost Documentation

- Specify AWS region for pricing
- Show calculation formulas
- Use realistic usage estimates
- Separate dev and prod environments
- Estimated monthly costs (dev and prod), cost breakdown by service, cost optimization strategies, potential savings quantified

### Environment Sizing

- Dev: minimize resources (1 NAT Gateway, smaller instances)
- Prod: high availability (3 NAT Gateways, appropriate sizing)

### VPC Endpoints

Use Gateway endpoints for S3 and DynamoDB to avoid NAT Gateway data transfer charges:

```typescript
gatewayEndpoints: {
  s3: { service: ec2.GatewayVpcEndpointAwsService.S3 },
  dynamodb: { service: ec2.GatewayVpcEndpointAwsService.DYNAMODB },
}
```

## Multilingual Support

1. **Maintain Parallel Structure**: README.md and README.ja.md must have identical sections and consistent content depth.
2. **Technical Terms**: AWS service names stay in English; general concepts use Japanese; code examples are identical in both versions.
3. **Translation Quality**: natural Japanese (not literal translation), maintain technical accuracy, keep consistent terminology (see `.github/instructions/readme-template-ja.md`).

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
| Multi-AZ | マルチAZ |
