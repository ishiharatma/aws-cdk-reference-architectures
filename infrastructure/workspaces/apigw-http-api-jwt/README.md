# API Gateway HTTP API + JWT Authorizer — Cognito Tokens, Route-Level Scopes

*Read this in other languages:* [![🇯🇵 日本語](https://img.shields.io/badge/%F0%9F%87%AF%F0%9F%87%B5-日本語-white)](./README.ja.md) [![🇺🇸 English](https://img.shields.io/badge/%F0%9F%87%BA%F0%9F%87%B8-English-white)](./README.md)

![Level 200](https://img.shields.io/badge/Level-200-blue?style=flat-square)
![Services](https://img.shields.io/badge/Services-API%20Gateway%20HTTP%20API%20%7C%20Cognito%20%7C%20Lambda%20%7C%20CloudWatch%20Logs-orange?style=flat-square)

> **Deploy-verified** in ap-northeast-1 on 2026-12-29. See [Observed results](#observed-results).

An HTTP API (API Gateway v2) is the cheaper, simpler API Gateway. It has no Cognito-specific authorizer: instead it has a **built-in JWT authorizer** that validates any OIDC token by issuer and audience and checks OAuth scopes per route, with no Lambda authorizer to write. This pattern puts it in front of two Lambda functions and wires it to a Cognito user pool built for a browser SPA.

In this pattern, you learn:

- How to configure a Cognito **public app client** for a SPA (no secret, authorization code grant, SRP) and why
- How `HttpJwtAuthorizer` validates **issuer** and **audience** — and why the client id works as the audience for Cognito access tokens that have no `aud` claim
- How **route-level authorization scopes** turn the JWT authorizer into authorization, not just authentication
- How to make the API **secure by default** (default authorizer + one explicit public route)
- **CORS**, **JSON access logs** and **stage throttling** on an HTTP API
- When to pick **HTTP API vs REST API**

For the REST API version (Cognito user pool authorizer, groups, machine client, per-user data), see [cognito-apigw-auth](../cognito-apigw-auth/).

## Architecture

![Architecture](./overview.png)

```
 Browser SPA                      Amazon Cognito user pool
 (https://app.example.com)        ├─ App client "spa" (no secret, code grant, SRP)
   │  1. sign in (Hosted UI,      ├─ Resource server "items-api"
   │     code + PKCE) ──────────► │    scopes: items.read, items.write
   │  ◄── access token (JWT) ──── └─ Domain <prefix>.auth.<region>.amazoncognito.com
   │
   │  2. Authorization: Bearer <access token>
   ▼
 API Gateway HTTP API  ($default stage: auto deploy, throttling, JSON access logs ──► CloudWatch Logs)
   ├─ CORS preflight (answered by API Gateway, no route, no authorizer)
   ├─ JWT authorizer "cognito-jwt"  (issuer = user pool, audience = app client id)
   │
   ├─ GET  /health  ── NONE ─────────────────────────► Lambda health (python3.15, arm64)
   ├─ GET  /items   ── JWT + scope items-api/items.read ──┐
   └─ POST /items   ── JWT + scope items-api/items.write ─┴► Lambda items (claims from requestContext)
```

## Main components

| Component | Resource | Notes |
|---|---|---|
| User pool | `AWS::Cognito::UserPool` | Admin-created users only, e-mail sign-in, 12+ character password policy, optional TOTP MFA, Essentials plan |
| Resource server | `AWS::Cognito::UserPoolResourceServer` | Identifier `items-api`, scopes `items.read` / `items.write` |
| SPA app client | `AWS::Cognito::UserPoolClient` | `GenerateSecret: false`, `AllowedOAuthFlows: [code]`, `ALLOW_USER_SRP_AUTH` + `ALLOW_REFRESH_TOKEN_AUTH`, token revocation, user-existence errors hidden |
| Domain | `AWS::Cognito::UserPoolDomain` | Cognito prefix domain for the Hosted UI |
| HTTP API | `AWS::ApiGatewayV2::Api` | CORS for the SPA origin; default authorizer = JWT |
| JWT authorizer | `AWS::ApiGatewayV2::Authorizer` | `AuthorizerType: JWT`, `IdentitySource: $request.header.Authorization` |
| Routes | `AWS::ApiGatewayV2::Route` ×3 | `GET /health` (NONE), `GET /items` (read scope), `POST /items` (write scope) |
| Integrations | `AWS::ApiGatewayV2::Integration` ×3 | `AWS_PROXY`, payload format `2.0` |
| Stage | `AWS::ApiGatewayV2::Stage` | `$default`, auto deploy, rate/burst limits, JSON access log format |
| Functions | `AWS::Lambda::Function` ×2 | Inline Python, own log group, own role (write to that log group only) |

## Design decisions

### Why a JWT authorizer (and not a Lambda authorizer or `HttpUserPoolAuthorizer`)

The JWT authorizer is evaluated by API Gateway itself: it downloads the issuer's JWKS, checks the signature, `exp`, `iss`, the audience and the scopes, and caches the keys. There is no function to write, test, pay for or keep warm. `aws-apigatewayv2-authorizers` also has `HttpUserPoolAuthorizer`, which renders the same `JWT` authorizer with the Cognito issuer filled in. This pattern uses the generic `HttpJwtAuthorizer` on purpose so that the issuer URL is visible: replacing Cognito by another OIDC provider (Entra ID, Auth0, Keycloak) changes only the issuer and the audience. Use a Lambda authorizer only when the decision needs data that is not in the token.

### Audience = app client id, even for access tokens

Cognito **ID tokens** have `aud` = app client id. Cognito **access tokens** have no `aud`; they have `client_id`. The JWT authorizer checks `client_id` against `jwtAudience` when `aud` is absent, so one audience entry (the client id) accepts both. List every app client that may call the API; a token from another client of the same pool is rejected.

### Scopes make it authorization, and force access tokens

A route without `authorizationScopes` accepts any valid token from the pool — including ID tokens. With scopes, API Gateway requires at least one of the route's scopes in the token's `scope` claim. ID tokens have no `scope` claim, so scoped routes accept **access tokens only**, which is what an API should receive. Missing or invalid token → `401`; valid token without the scope → `403`.

Custom scopes are defined on a **resource server** and their full name is `<identifier>/<scope>` (`items-api/items.read`). The client must be allowed the scope (`AllowedOAuthScopes`) and the SPA must request it in the `scope` parameter of the authorize request.

### Secure by default

`defaultAuthorizer` on the `HttpApi` attaches the JWT authorizer to every route added later. The health route opts out explicitly with `HttpNoneAuthorizer`, which is also the only cdk-nag `APIG4` suppression. Forgetting an authorizer on a new route is then impossible; forgetting to open one is a visible `401`.

### SPA client: no secret, code grant, SRP

A browser cannot keep a client secret, so `generateSecret: false`. The implicit grant (tokens in the URL fragment) is not enabled; the SPA uses the authorization code grant with PKCE, which Cognito supports for public clients. `authFlows: { userSrp: true }` lets an SDK such as Amplify sign in without sending the password (SRP); `ALLOW_REFRESH_TOKEN_AUTH` is added by CDK automatically. `USER_PASSWORD_AUTH` and `ADMIN_USER_PASSWORD_AUTH` are deliberately off. Token revocation is on so that sign-out can revoke the refresh token, and `PreventUserExistenceErrors` hides whether an e-mail address is registered.

### CORS without an OPTIONS route

With `corsPreflight` set, API Gateway answers preflight `OPTIONS` requests itself, before route matching and without calling the authorizer, so the browser's preflight (which never carries the `Authorization` header) does not fail with `401`. The template has three routes and no `OPTIONS` route. Allow only the SPA's origins; `*` with credentials is not allowed by browsers.

### Custom `$default` stage for logs and throttling

`createDefaultStage: false` + an explicit `HttpStage` named `$default` gives the same URL without a stage path, plus access logs and default route throttling. HTTP APIs write access logs without the account-level CloudWatch role that REST APIs need. The JSON format includes `$context.authorizer.error`, which is the fastest way to see why a token was rejected (expired, wrong audience, missing scope).

### Payload format 2.0

Version 2.0 is the HTTP API format: a smaller event, `routeKey`, cookies as a list, and the verified claims in `event.requestContext.authorizer.jwt.claims`. The function never parses the token; it trusts what the authorizer verified. A function can return a plain dict and API Gateway infers the status code, but this sample returns explicit `statusCode`/`headers`/`body`.

### HTTP API vs REST API

| | HTTP API (this pattern) | REST API ([cognito-apigw-auth](../cognito-apigw-auth/)) |
|---|---|---|
| Price (ap-northeast-1, first tier) | about USD 1.29 per million requests | about USD 4.25 per million requests |
| JWT / OIDC authorizer | Built-in (any OIDC issuer) | Cognito user pool authorizer only; others need a Lambda authorizer |
| Lambda authorizer | Yes (simple responses available) | Yes |
| IAM authorization | Yes | Yes |
| AWS WAF | **No direct association** (put CloudFront + WAF in front) | Yes, on the stage |
| API keys / usage plans | No | Yes |
| Request validation, mapping templates | No (parameter mapping only) | Yes |
| Caching | No | Yes |
| Private endpoint (API reachable only from a VPC) | No (private integrations to a VPC are supported) | Yes |
| X-Ray tracing | No | Yes |
| CORS | Built-in configuration | Mock OPTIONS methods / gateway responses |
| Deployment | Auto deploy | Deployment + stage |

Choose HTTP API for a Lambda/HTTP backend protected by OIDC tokens. Choose REST API when you need WAF on the API itself, API keys and usage plans, request validation, caching or a private API.

## Parameters

`parameters/dev-params.ts` (`httpApiJwt`):

| Name | Example | Description |
|---|---|---|
| `callbackUrls` | `['http://localhost:5173/callback']` | Where the Hosted UI redirects with the authorization code |
| `logoutUrls` | `['http://localhost:5173/']` | Where `/logout` redirects |
| `cognitoDomainPrefix` | `example-dev-http-api-jwt` | Must be unique in the Region; change it before deploying |
| `accessTokenValidityMinutes` | `60` | Lifetime of access and ID tokens |
| `refreshTokenValidityDays` | `30` | Lifetime of the refresh token |
| `cors.allowOrigins` | `['http://localhost:5173']` | SPA origins |
| `cors.maxAgeSeconds` | `600` | Preflight cache time |
| `throttle.rateLimit` / `burstLimit` | `50` / `100` | Default route throttling of the stage |
| `logRetentionDays` | `14` | Retention of the access log group and the function log groups |

## Deploy and test

```bash
cd infrastructure/workspaces/apigw-http-api-jwt
npm ci            # from infrastructure/ (npm workspaces)
npm test          # unit + snapshot + cdk-nag
PROJECT=example ENV=dev npm run synth
PROJECT=example ENV=dev npm run stage:deploy:all
```

After the deploy, read the outputs (`ApiUrl`, `UserPoolId`, `SpaClientId`, `HostedUiBaseUrl`, `ReadScope`, `WriteScope`) and try it:

```bash
API=<ApiUrl>; POOL=<UserPoolId>; CLIENT=<SpaClientId>; HOSTED=<HostedUiBaseUrl>

# 1. Public route
curl -i "${API}health"                    # 200

# 2. No token -> 401
curl -i "${API}items"

# 3. Create a test user
aws cognito-idp admin-create-user --user-pool-id "$POOL" --username user@example.com \
  --user-attributes Name=email,Value=user@example.com Name=email_verified,Value=true --message-action SUPPRESS
aws cognito-idp admin-set-user-password --user-pool-id "$POOL" --username user@example.com \
  --password '<a password matching the policy>' --permanent

# 4. Authorization code + PKCE
VERIFIER=$(openssl rand -base64 48 | tr -d '=+/' | cut -c1-64)
CHALLENGE=$(printf '%s' "$VERIFIER" | openssl dgst -sha256 -binary | openssl base64 | tr '+/' '-_' | tr -d '=')
echo "${HOSTED}/oauth2/authorize?response_type=code&client_id=${CLIENT}&redirect_uri=http://localhost:5173/callback&scope=openid+email+items-api/items.read&code_challenge_method=S256&code_challenge=${CHALLENGE}"
# Open it, sign in, copy ?code=... from the redirected URL (nothing needs to listen on localhost)
TOKEN=$(curl -s -X POST "${HOSTED}/oauth2/token" -H 'Content-Type: application/x-www-form-urlencoded' \
  -d "grant_type=authorization_code&client_id=${CLIENT}&code=<code>&redirect_uri=http://localhost:5173/callback&code_verifier=${VERIFIER}" \
  | jq -r .access_token)

curl -i -H "Authorization: Bearer $TOKEN" "${API}items"                       # 200 (items.read)
curl -i -H "Authorization: Bearer $TOKEN" -X POST -H 'Content-Type: application/json' -d '{"name":"x"}' "${API}items" # 403 (no items.write)
```

Request `items-api/items.write` in the authorize URL as well to get `201` on `POST /items`. Sending the ID token instead of the access token returns `403` on both scoped routes. Check the access log group `/aws/apigateway/<project>-<env>-http-api-jwt/access` for `authorizerError`.

## Observed results

| Test | Result |
| --- | --- |
| `GET /health` without a token | `200` |
| `GET /items`: no token / malformed token / tampered signature | `401` each |
| Preflight from the allowed origin / another origin | CORS headers returned / no CORS headers |
| Read-scope access token | `GET /items` `200`, `POST /items` `403` |
| Read and write scopes | `POST /items` `201` |
| ID token instead of the access token | `403` |
| `POST /items` with a body that is not JSON | `400` |

- **The access log says why a token was rejected.** `authorizerError` was `missing: token not provided`, `invalid_token: crypto/rsa: verification error` and `insufficient_scope: expected scopes: [items-api/items.write]`.
- **A body can arrive base64-encoded.** `curl -d` without a `Content-Type` header sends `application/x-www-form-urlencoded`. The HTTP API then sets `isBase64Encoded: true`, and a function that passes `body` straight to `json.loads` fails with `500`. The items function decodes it first.
- **Not tested**: throttling, token expiry, MFA enrollment, and sign-in from a real SPA (the PKCE flow was scripted).

## Cost estimate (ap-northeast-1, rough, monthly)

Estimate only; check the pricing pages before relying on it.

| Item | Assumption | Approx. USD/month |
|---|---|---|
| HTTP API | 1 million requests | ~1.3 |
| Cognito (Essentials) | under 10,000 MAU (free tier) | 0 |
| Lambda | 1 million × 128 MB × 50 ms, arm64 | < 1 (free tier covers it) |
| CloudWatch Logs | ~1 GB access + function logs | ~1 |
| **Total** | | **~2–3** |

The Plus feature plan (threat protection) is billed per MAU and is not enabled here.

## Cleanup

```bash
PROJECT=example ENV=dev npm run stage:destroy:all
```

The user pool, log groups and functions have `RemovalPolicy.DESTROY` and user pool deletion protection is off, so everything is removed, including the test users.

## cdk-nag suppressions

| Rule | Resource | Reason |
|---|---|---|
| AwsSolutions-APIG4 | `GET /health` route | The one intentionally public route, opted out explicitly |
| AwsSolutions-COG2 | User pool | MFA optional (TOTP) for the sample; set `Mfa.REQUIRED` for production |
| AwsSolutions-COG8 | User pool | Essentials plan to keep the sample cheap; Plus adds threat protection |

## References

- [Controlling access to HTTP APIs with JWT authorizers](https://docs.aws.amazon.com/apigateway/latest/developerguide/http-api-jwt-authorizer.html)
- [Choose between REST APIs and HTTP APIs](https://docs.aws.amazon.com/apigateway/latest/developerguide/http-api-vs-rest.html)
- [Configuring CORS for an HTTP API](https://docs.aws.amazon.com/apigateway/latest/developerguide/http-api-cors.html)
- [Configuring logging for an HTTP API](https://docs.aws.amazon.com/apigateway/latest/developerguide/http-api-logging.html)
- [Throttle requests to your HTTP APIs](https://docs.aws.amazon.com/apigateway/latest/developerguide/http-api-throttling.html)
- [Lambda proxy integrations for HTTP APIs (payload format)](https://docs.aws.amazon.com/apigateway/latest/developerguide/http-api-develop-integrations-lambda.html)
- [Scopes, M2M, and resource servers (Cognito)](https://docs.aws.amazon.com/cognito/latest/developerguide/cognito-user-pools-define-resource-servers.html)
- [Application-specific settings with app clients (Cognito)](https://docs.aws.amazon.com/cognito/latest/developerguide/user-pool-settings-client-apps.html)
