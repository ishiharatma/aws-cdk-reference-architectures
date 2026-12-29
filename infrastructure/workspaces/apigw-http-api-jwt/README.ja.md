# API Gateway HTTP API + JWT オーソライザー — Cognito トークンとルート単位のスコープ

*Read this in other languages:* [![🇯🇵 日本語](https://img.shields.io/badge/%F0%9F%87%AF%F0%9F%87%B5-日本語-white)](./README.ja.md) [![🇺🇸 English](https://img.shields.io/badge/%F0%9F%87%BA%F0%9F%87%B8-English-white)](./README.md)

![Level 200](https://img.shields.io/badge/Level-200-blue?style=flat-square)
![Services](https://img.shields.io/badge/Services-API%20Gateway%20HTTP%20API%20%7C%20Cognito%20%7C%20Lambda%20%7C%20CloudWatch%20Logs-orange?style=flat-square)

> **デプロイ検証済み**（ap-northeast-1、2026-12-29）。結果は[実測結果](#実測結果)にまとめました。

HTTP API（API Gateway v2）は、より安くシンプルな API Gateway です。Cognito 専用のオーソライザーはありませんが、代わりに**組み込みの JWT オーソライザー**があり、任意の OIDC トークンを発行者（issuer）とオーディエンスで検証し、ルートごとに OAuth スコープを確認します。Lambda オーソライザーを書く必要はありません。このパターンでは、2 つの Lambda 関数の前に HTTP API を置き、ブラウザ SPA 向けに構成した Cognito ユーザープールと接続します。

このパターンで学べること:

- SPA 向け Cognito **パブリックアプリクライアント**（シークレットなし、認可コードグラント、SRP）の設定とその理由
- `HttpJwtAuthorizer` が **issuer** と **audience** をどう検証するか、そして `aud` クレームを持たない Cognito アクセストークンでもクライアント ID をオーディエンスに指定すれば通る理由
- **ルート単位の認可スコープ**で、JWT オーソライザーを「認証」だけでなく「認可」に使う方法
- **デフォルトで保護**された API（デフォルトオーソライザー + 明示的な公開ルート 1 つ）
- HTTP API の **CORS**、**JSON アクセスログ**、**ステージのスロットリング**
- **HTTP API と REST API** の使い分け

REST API 版（Cognito ユーザープールオーソライザー、グループ、マシンクライアント、ユーザー単位のデータ）は [cognito-apigw-auth](../cognito-apigw-auth/) を参照してください。

## アーキテクチャ

![構成図](./overview.png)

```
 ブラウザ SPA                     Amazon Cognito ユーザープール
 (https://app.example.com)        ├─ アプリクライアント "spa"（シークレットなし、code グラント、SRP）
   │  1. サインイン（Hosted UI、   ├─ リソースサーバー "items-api"
   │     code + PKCE）──────────► │    スコープ: items.read, items.write
   │  ◄── アクセストークン(JWT) ── └─ ドメイン <prefix>.auth.<region>.amazoncognito.com
   │
   │  2. Authorization: Bearer <アクセストークン>
   ▼
 API Gateway HTTP API（$default ステージ: 自動デプロイ、スロットリング、JSON アクセスログ ──► CloudWatch Logs）
   ├─ CORS プリフライト（API Gateway が応答。ルートもオーソライザーも通らない）
   ├─ JWT オーソライザー "cognito-jwt"（issuer = ユーザープール、audience = アプリクライアント ID）
   │
   ├─ GET  /health  ── NONE ─────────────────────────► Lambda health (python3.15, arm64)
   ├─ GET  /items   ── JWT + スコープ items-api/items.read ──┐
   └─ POST /items   ── JWT + スコープ items-api/items.write ─┴► Lambda items（requestContext のクレームを利用）
```

## 主なコンポーネント

| コンポーネント | リソース | 説明 |
|---|---|---|
| ユーザープール | `AWS::Cognito::UserPool` | 管理者作成ユーザーのみ、メールでサインイン、12 文字以上のパスワードポリシー、任意の TOTP MFA、Essentials プラン |
| リソースサーバー | `AWS::Cognito::UserPoolResourceServer` | 識別子 `items-api`、スコープ `items.read` / `items.write` |
| SPA アプリクライアント | `AWS::Cognito::UserPoolClient` | `GenerateSecret: false`、`AllowedOAuthFlows: [code]`、`ALLOW_USER_SRP_AUTH` + `ALLOW_REFRESH_TOKEN_AUTH`、トークン取り消し、ユーザー存在エラーの隠蔽 |
| ドメイン | `AWS::Cognito::UserPoolDomain` | Hosted UI 用の Cognito プレフィックスドメイン |
| HTTP API | `AWS::ApiGatewayV2::Api` | SPA オリジン向け CORS、デフォルトオーソライザー = JWT |
| JWT オーソライザー | `AWS::ApiGatewayV2::Authorizer` | `AuthorizerType: JWT`、`IdentitySource: $request.header.Authorization` |
| ルート | `AWS::ApiGatewayV2::Route` ×3 | `GET /health`（NONE）、`GET /items`（read スコープ）、`POST /items`（write スコープ） |
| 統合 | `AWS::ApiGatewayV2::Integration` ×3 | `AWS_PROXY`、ペイロード形式 `2.0` |
| ステージ | `AWS::ApiGatewayV2::Stage` | `$default`、自動デプロイ、レート／バースト制限、JSON アクセスログ形式 |
| 関数 | `AWS::Lambda::Function` ×2 | インライン Python、専用ロググループ、専用ロール（そのロググループへの書き込みのみ） |

## 設計判断

### JWT オーソライザーを選ぶ理由（Lambda オーソライザーや `HttpUserPoolAuthorizer` ではなく）

JWT オーソライザーは API Gateway 自身が評価します。発行者の JWKS を取得して署名・`exp`・`iss`・オーディエンス・スコープを確認し、鍵をキャッシュします。書いてテストして料金を払い、コールドスタートを気にする関数はありません。`aws-apigatewayv2-authorizers` には `HttpUserPoolAuthorizer` もあり、Cognito の issuer を埋めた同じ `JWT` オーソライザーを生成します。このパターンでは issuer URL を見えるようにするため、あえて汎用の `HttpJwtAuthorizer` を使っています。Cognito を別の OIDC プロバイダー（Entra ID、Auth0、Keycloak）に置き換えるときは issuer と audience を変えるだけです。トークンに含まれないデータで判断する必要があるときだけ Lambda オーソライザーを使います。

### アクセストークンでも audience = アプリクライアント ID

Cognito の **ID トークン**は `aud` = アプリクライアント ID を持ちます。Cognito の**アクセストークン**には `aud` がなく、代わりに `client_id` があります。JWT オーソライザーは `aud` がない場合 `client_id` を `jwtAudience` と照合するため、クライアント ID を 1 つ指定すれば両方を受け付けます。API を呼んでよいアプリクライアントはすべて列挙します。同じプールの別クライアントが発行したトークンは拒否されます。

### スコープで「認可」になり、アクセストークンが必須になる

`authorizationScopes` のないルートは、プールが発行した有効なトークンなら何でも（ID トークンも）受け付けます。スコープを指定すると、トークンの `scope` クレームにルートのスコープが 1 つ以上含まれていることが必要になります。ID トークンには `scope` クレームがないため、スコープ付きルートは**アクセストークンのみ**を受け付けます。API が受け取るべきなのはアクセストークンです。トークンがない・無効 → `401`、有効だがスコープ不足 → `403` です。

カスタムスコープは**リソースサーバー**に定義し、正式名は `<識別子>/<スコープ>`（`items-api/items.read`）です。クライアントにそのスコープを許可し（`AllowedOAuthScopes`）、SPA は authorize リクエストの `scope` パラメータで要求する必要があります。

### デフォルトで保護

`HttpApi` の `defaultAuthorizer` により、後から追加するルートにもすべて JWT オーソライザーが付きます。ヘルスチェックのルートだけが `HttpNoneAuthorizer` で明示的に除外され、cdk-nag の `APIG4` 抑制もこの 1 か所だけです。新しいルートにオーソライザーを付け忘れることはなくなり、公開し忘れた場合は目に見える `401` になります。

### SPA クライアント: シークレットなし、code グラント、SRP

ブラウザはクライアントシークレットを秘密にできないため `generateSecret: false` にします。インプリシットグラント（URL フラグメントでトークンを返す）は有効にせず、SPA は PKCE 付きの認可コードグラントを使います（Cognito はパブリッククライアントで PKCE をサポートします）。`authFlows: { userSrp: true }` で Amplify などの SDK がパスワードを送らずに（SRP で）サインインできます。`ALLOW_REFRESH_TOKEN_AUTH` は CDK が自動で追加します。`USER_PASSWORD_AUTH` と `ADMIN_USER_PASSWORD_AUTH` は意図的に無効です。サインアウト時にリフレッシュトークンを取り消せるようトークン取り消しを有効にし、`PreventUserExistenceErrors` でメールアドレスが登録済みかどうかを隠します。

### OPTIONS ルートなしの CORS

`corsPreflight` を設定すると、API Gateway がプリフライトの `OPTIONS` リクエストにルートマッチングより前に、オーソライザーを呼ばずに応答します。そのため `Authorization` ヘッダーを持たないブラウザのプリフライトが `401` で失敗しません。テンプレートのルートは 3 つで、`OPTIONS` ルートはありません。許可するオリジンは SPA のものだけにします（認証情報付きで `*` はブラウザが許可しません）。

### ログとスロットリングのための独自 `$default` ステージ

`createDefaultStage: false` と、`$default` という名前の明示的な `HttpStage` で、ステージパスのない同じ URL に加えてアクセスログとデフォルトルートのスロットリングを設定します。HTTP API のアクセスログには、REST API で必要なアカウント単位の CloudWatch ロールは不要です。JSON 形式に `$context.authorizer.error` を含めているので、トークンが拒否された理由（期限切れ、audience 不一致、スコープ不足）をすぐに確認できます。

### ペイロード形式 2.0

2.0 は HTTP API の形式です。イベントが小さく、`routeKey` があり、Cookie はリストで渡され、検証済みのクレームは `event.requestContext.authorizer.jwt.claims` に入ります。関数はトークンを解析せず、オーソライザーが検証した内容を信頼します。関数は dict をそのまま返しても API Gateway がステータスコードを推定しますが、このサンプルでは `statusCode`/`headers`/`body` を明示しています。

### HTTP API と REST API の比較

| | HTTP API（このパターン） | REST API（[cognito-apigw-auth](../cognito-apigw-auth/)） |
|---|---|---|
| 料金（ap-northeast-1、最初の階層） | 100 万リクエストあたり約 1.29 USD | 100 万リクエストあたり約 4.25 USD |
| JWT / OIDC オーソライザー | 組み込み（任意の OIDC 発行者） | Cognito ユーザープールオーソライザーのみ。それ以外は Lambda オーソライザー |
| Lambda オーソライザー | あり（シンプルレスポンス可） | あり |
| IAM 認可 | あり | あり |
| AWS WAF | **直接関連付け不可**（前段に CloudFront + WAF） | ステージに関連付け可 |
| API キー／使用量プラン | なし | あり |
| リクエスト検証、マッピングテンプレート | なし（パラメータマッピングのみ） | あり |
| キャッシュ | なし | あり |
| プライベートエンドポイント（VPC からのみ到達可能な API） | なし（VPC へのプライベート統合は可） | あり |
| X-Ray トレース | なし | あり |
| CORS | 組み込み設定 | Mock の OPTIONS メソッド／ゲートウェイレスポンス |
| デプロイ | 自動デプロイ | デプロイ + ステージ |

OIDC トークンで保護する Lambda/HTTP バックエンドなら HTTP API を選びます。API 自体への WAF、API キーと使用量プラン、リクエスト検証、キャッシュ、プライベート API が必要なら REST API を選びます。

## パラメータ

`parameters/dev-params.ts`（`httpApiJwt`）:

| 名前 | 例 | 説明 |
|---|---|---|
| `callbackUrls` | `['http://localhost:5173/callback']` | Hosted UI が認可コード付きでリダイレクトする先 |
| `logoutUrls` | `['http://localhost:5173/']` | `/logout` 後のリダイレクト先 |
| `cognitoDomainPrefix` | `example-dev-http-api-jwt` | リージョン内で一意である必要あり。デプロイ前に変更すること |
| `accessTokenValidityMinutes` | `60` | アクセストークンと ID トークンの有効期間 |
| `refreshTokenValidityDays` | `30` | リフレッシュトークンの有効期間 |
| `cors.allowOrigins` | `['http://localhost:5173']` | SPA のオリジン |
| `cors.maxAgeSeconds` | `600` | プリフライトのキャッシュ時間 |
| `throttle.rateLimit` / `burstLimit` | `50` / `100` | ステージのデフォルトルートのスロットリング |
| `logRetentionDays` | `14` | アクセスロググループと関数ロググループの保持期間 |

## デプロイとテスト

```bash
cd infrastructure/workspaces/apigw-http-api-jwt
npm ci            # infrastructure/ で実行（npm workspaces）
npm test          # unit + snapshot + cdk-nag
PROJECT=example ENV=dev npm run synth
PROJECT=example ENV=dev npm run stage:deploy:all
```

デプロイ後、出力（`ApiUrl`、`UserPoolId`、`SpaClientId`、`HostedUiBaseUrl`、`ReadScope`、`WriteScope`）を確認して試します:

```bash
API=<ApiUrl>; POOL=<UserPoolId>; CLIENT=<SpaClientId>; HOSTED=<HostedUiBaseUrl>

# 1. 公開ルート
curl -i "${API}health"                    # 200

# 2. トークンなし -> 401
curl -i "${API}items"

# 3. テストユーザーの作成
aws cognito-idp admin-create-user --user-pool-id "$POOL" --username user@example.com \
  --user-attributes Name=email,Value=user@example.com Name=email_verified,Value=true --message-action SUPPRESS
aws cognito-idp admin-set-user-password --user-pool-id "$POOL" --username user@example.com \
  --password '<ポリシーを満たすパスワード>' --permanent

# 4. 認可コード + PKCE
VERIFIER=$(openssl rand -base64 48 | tr -d '=+/' | cut -c1-64)
CHALLENGE=$(printf '%s' "$VERIFIER" | openssl dgst -sha256 -binary | openssl base64 | tr '+/' '-_' | tr -d '=')
echo "${HOSTED}/oauth2/authorize?response_type=code&client_id=${CLIENT}&redirect_uri=http://localhost:5173/callback&scope=openid+email+items-api/items.read&code_challenge_method=S256&code_challenge=${CHALLENGE}"
# ブラウザで開いてサインインし、リダイレクト先 URL の ?code=... をコピー（localhost で何も起動していなくてよい）
TOKEN=$(curl -s -X POST "${HOSTED}/oauth2/token" -H 'Content-Type: application/x-www-form-urlencoded' \
  -d "grant_type=authorization_code&client_id=${CLIENT}&code=<code>&redirect_uri=http://localhost:5173/callback&code_verifier=${VERIFIER}" \
  | jq -r .access_token)

curl -i -H "Authorization: Bearer $TOKEN" "${API}items"                       # 200（items.read）
curl -i -H "Authorization: Bearer $TOKEN" -X POST -H 'Content-Type: application/json' -d '{"name":"x"}' "${API}items" # 403（items.write なし）
```

authorize URL で `items-api/items.write` も要求すると `POST /items` が `201` になります。アクセストークンの代わりに ID トークンを送ると、スコープ付きの両ルートで `403` になります。拒否理由はアクセスロググループ `/aws/apigateway/<project>-<env>-http-api-jwt/access` の `authorizerError` で確認できます。

## 実測結果

| テスト | 結果 |
| --- | --- |
| トークンなしの `GET /health` | `200` |
| `GET /items`: トークンなし / 形式不正 / 署名を改ざん | いずれも `401` |
| 許可したオリジン / 別のオリジンからのプリフライト | CORS ヘッダーあり / CORS ヘッダーなし |
| 読み取りスコープのアクセストークン | `GET /items` は `200`、`POST /items` は `403` |
| 読み取りと書き込みのスコープ | `POST /items` は `201` |
| アクセストークンの代わりに ID トークン | `403` |
| JSON ではない本文の `POST /items` | `400` |

- **トークンが拒否された理由はアクセスログで分かります。** `authorizerError` には `missing: token not provided`、`invalid_token: crypto/rsa: verification error`、`insufficient_scope: expected scopes: [items-api/items.write]` が記録されました。
- **本文は base64 で届くことがあります。** `Content-Type` ヘッダーなしの `curl -d` は `application/x-www-form-urlencoded` で送信します。このとき HTTP API は `isBase64Encoded: true` を付けるため、`body` をそのまま `json.loads` に渡す関数は `500` になります。items 関数は先にデコードします。
- **未確認**: スロットリング、トークンの期限切れ、MFA の登録、実際の SPA からのサインイン（PKCE フローはスクリプトで実行）。

## コスト概算（ap-northeast-1、月額の目安）

あくまで概算です。利用前に料金ページを確認してください。

| 項目 | 前提 | 概算 USD/月 |
|---|---|---|
| HTTP API | 100 万リクエスト | 約 1.3 |
| Cognito（Essentials） | 10,000 MAU 未満（無料枠） | 0 |
| Lambda | 100 万回 × 128 MB × 50 ms、arm64 | 1 未満（無料枠内） |
| CloudWatch Logs | アクセスログ + 関数ログ 約 1 GB | 約 1 |
| **合計** | | **約 2〜3** |

Plus 機能プラン（脅威保護）は MAU 課金で、ここでは有効にしていません。

## クリーンアップ

```bash
PROJECT=example ENV=dev npm run stage:destroy:all
```

ユーザープール、ロググループ、関数は `RemovalPolicy.DESTROY` で、ユーザープールの削除保護も無効なので、テストユーザーを含めてすべて削除されます。

## cdk-nag の抑制

| ルール | リソース | 理由 |
|---|---|---|
| AwsSolutions-APIG4 | `GET /health` ルート | 意図的に公開する唯一のルート。明示的に除外 |
| AwsSolutions-COG2 | ユーザープール | サンプルでは MFA を任意（TOTP）。本番では `Mfa.REQUIRED` |
| AwsSolutions-COG8 | ユーザープール | サンプルを安価にするため Essentials プラン。Plus で脅威保護が追加される |

## 参考資料

- [JWT オーソライザーを使用した HTTP API へのアクセスの制御](https://docs.aws.amazon.com/apigateway/latest/developerguide/http-api-jwt-authorizer.html)
- [REST API と HTTP API の選択](https://docs.aws.amazon.com/apigateway/latest/developerguide/http-api-vs-rest.html)
- [HTTP API の CORS の設定](https://docs.aws.amazon.com/apigateway/latest/developerguide/http-api-cors.html)
- [HTTP API のログ記録の設定](https://docs.aws.amazon.com/apigateway/latest/developerguide/http-api-logging.html)
- [HTTP API へのリクエストのスロットリング](https://docs.aws.amazon.com/apigateway/latest/developerguide/http-api-throttling.html)
- [HTTP API の Lambda プロキシ統合（ペイロード形式）](https://docs.aws.amazon.com/apigateway/latest/developerguide/http-api-develop-integrations-lambda.html)
- [スコープ、M2M、リソースサーバー（Cognito）](https://docs.aws.amazon.com/cognito/latest/developerguide/cognito-user-pools-define-resource-servers.html)
- [アプリクライアントによるアプリケーション固有の設定（Cognito）](https://docs.aws.amazon.com/cognito/latest/developerguide/user-pool-settings-client-apps.html)
