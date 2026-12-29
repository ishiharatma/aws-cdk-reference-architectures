# S3 Presigned URL Upload — ファイル本体を Lambda に通さないブラウザ直接アップロード

*Read this in other languages:* [![🇯🇵 日本語](https://img.shields.io/badge/%F0%9F%87%AF%F0%9F%87%B5-日本語-white)](./README.ja.md) [![🇺🇸 English](https://img.shields.io/badge/%F0%9F%87%BA%F0%9F%87%B8-English-white)](./README.md)

![Level 200](https://img.shields.io/badge/Level-200-blue?style=flat-square)
![Services](https://img.shields.io/badge/Services-S3%20%7C%20API%20Gateway%20%7C%20Lambda%20%7C%20EventBridge%20%7C%20SQS-orange?style=flat-square)

> **デプロイ検証済み**（ap-northeast-1、2026-12-29）。結果は[実測結果](#-実測結果)にまとめました。

ファイルを API 経由（ブラウザ → API Gateway → Lambda → S3）でアップロードすると、すぐに上限に当たります。API Gateway のペイロードは 10 MB、Lambda の同期呼び出しのペイロードは 6 MB まで、しかも中継するバイト数の分だけ Lambda の実行時間を払います。一般的な解決策は、バックエンドが発行する短命の **署名付き（presigned）** リクエストで、ブラウザから **S3 に直接** アップロードさせることです。このパターンはその流れを、必要なガードレール（サーバーが決めるキー、サイズと Content-Type の条件、1 オリジンだけに CORS を許可したプライベートバケット、受け入れ前の非同期検証）付きで構築します。

このパターンで学べること:

- **署名付き PUT と署名付き POST** の違いと、ここで POST を使う理由
- **POST ポリシーの条件**（キー、`content-length-range`、`Content-Type`）がセキュリティ境界である理由
- 署名付き URL の本当の寿命（**署名した認証情報と一緒に失効する**）
- アップロードしたファイルをまず **隔離プレフィックス** に置き、後から検証する理由
- CDK のカスタムリソースを使わずに **S3 イベントを EventBridge に送る** 方法

## 🏗️ アーキテクチャ概要

![構成図](./overview.png)

```text
 ブラウザ (https://app.example.com)
   │ 1. POST /uploads {"contentType":"image/png"}
   ▼
 API Gateway HTTP API ($default ステージ: CORS、スロットリング、アクセスログ)
   │
   ▼
 Lambda "issue-upload" ── uploads/<uuid> 用の署名付き POST を発行
   │  {url, fields, key, expiresIn} を返す            (ロール: uploads/* への s3:PutObject のみ)
   ▼
 ブラウザ ── 2. multipart/form-data POST (fields + ファイル) ──────► S3 アップロードバケット (プライベート)
                                                                    │  uploads/<uuid>   (隔離)
                                                                    │  accepted/<uuid>  (検証済み)
                                    3. "Object Created" イベント    │
 EventBridge ルール (プレフィックス uploads/) ◄─────────────────────┘
   │ 4 回 / 2 時間リトライ、その後 SQS DLQ
   ▼
 Lambda "validate-upload" ── HeadObject + 先頭 16 バイト (マジックナンバー)
   ├─ OK → accepted/<uuid> へ CopyObject、uploads/<uuid> を DeleteObject
   └─ NG → validation=rejected タグを付与、N 日後にライフサイクルで削除
```

### 主なコンポーネント

| コンポーネント | 役割 |
|---|---|
| `UploadBucket` | プライベートバケット: ブロックパブリックアクセス、BucketOwnerEnforced、SSE-S3、TLS 1.2 以上のみ、1 オリジンの CORS、ライフサイクルルール、EventBridge 通知 |
| `UploadApi` + `DefaultStage` | ルート `POST /uploads` 1 本の HTTP API。同じオリジンの CORS プリフライト、ステージのスロットリング、JSON アクセスログ |
| `IssueFunction` | Python 3.15 (arm64)。要求された Content-Type を許可リストと照合し、新しいランダムキーの署名付き POST を返す |
| `UploadCreatedRule` | このバケットの `uploads/` 配下の `Object Created` を拾う EventBridge ルール。リトライポリシーと SQS デッドレターキュー付き |
| `ValidateFunction` | サイズ、保存された Content-Type、マジックバイトを確認し、受け入れたファイルを `accepted/` に移動 |

## 🎯 設計判断

### 1. 署名付き PUT ではなく署名付き POST

| | 署名付き PUT | 署名付き POST |
|---|---|---|
| 署名対象 | 1 つのリクエスト: メソッド、バケット、キー、（任意で）ヘッダー | 条件を並べた **ポリシードキュメント**。フォームのフィールドがそれを満たす必要がある |
| サイズ制限 | S3 側では強制できない（`Content-Length` を署名に含めることはできるが、クライアントが事前に正確な値を知っている必要がある） | `content-length-range` 条件: 範囲外の本文を S3 が拒否 |
| Content-Type | `Content-Type` を署名ヘッダーに含めた場合のみ | `Content-Type` 条件（完全一致または `starts-with`） |
| クライアント実装 | `fetch(url, {method:'PUT', body:file})` | 返されたフィールドをすべて入れた `FormData`、ファイルは最後 |
| マルチパートアップロード | 可能（`UploadPart` ごとに署名） | 不可。1 リクエストで最大 5 GB |

PUT はクライアントが簡単で、巨大ファイル（マルチパート）にはこちらが適しています。ブラウザのアップロードフォームで **サイズの上限を必ずかけたい** 場合、S3 自身に強制させられるのは POST です。このパターンは POST を使います。

### 2. 条件がセキュリティ境界

署名付きリクエストはベアラートークンです。持っている人は誰でも、期限まで使えます。何が許されるかはポリシーの内容そのものなので、発行側で次を固定します。

- **`key = uploads/<uuid>`** をサーバーが決める。クライアントはパスを選べず、他人のオブジェクトを上書きできず、隔離プレフィックスの外にも書けない（キーに `starts-with` 条件を使うと、プレフィックス配下の任意の名前をクライアントが選べてしまう）。
- **`Content-Type` = 要求された値**。許可リスト（`allowedContentTypes`）にあるものだけ。
- **`content-length-range` 1 .. `maxUploadBytes`**。空や上限超えの本文は保存前に S3 が拒否する。
- **短い有効期限**（`presignExpirySeconds`、既定 300 秒）。ブラウザはアップロード直前に POST を取得する。

宣言された Content-Type はクライアントが書いたラベルにすぎません。そのため検証関数がオブジェクトの先頭バイトを読みます（設計判断 5）。

### 3. 署名付き URL の寿命は署名した認証情報より長くならない

URL は **発行関数の実行ロールのセッション**（一時的な認証情報）で署名されるので、フォームには `x-amz-security-token` も含まれます。S3 はそのセッションに対してリクエストを評価するため、セッションが失効すると `ExpiresIn` が残っていても URL は使えなくなり、セッションより長く有効になることはありません。実務上の帰結は 2 つです。

- `ExpiresIn` は短くし、署名付き POST をキャッシュしない。アップロードごとに発行する。
- アップロードは **署名したロール** として認可されるため、ロールの権限が本当の上限になる。ここでは発行ロールは `uploads/*` への `s3:PutObject` しか持たないので、発行関数のバグで別のキーに署名してしまっても、アップロードが `accepted/` に入ることはない。

発行済みの URL をまとめて無効にするには、発行ロールから `s3:PutObject` を外す（またはバケットポリシーに Deny を追加する）。

### 4. REST API ではなく HTTP API

API は小さな JSON を返すルート 1 本だけです。HTTP API で十分で、REST API よりリクエスト単価が安く、CORS プリフライトを組み込みで処理し、認証を追加するときに JWT オーソライザー（Cognito や任意の OIDC プロバイダー）をネイティブに使えます。API キーと使用量プラン、リクエスト検証モデル、API への AWS WAF といった REST API の機能はここでは不要です。必要なら REST API を選んでください。

スロットリングとアクセスログを設定するため、デフォルトステージは明示的に作成しています（`createDefaultStage: false` + `HttpStage '$default'`）。

### 5. 隔離プレフィックス、その後に非同期検証

ファイルは `uploads/` に置かれます。後続処理はこのプレフィックスを読んではいけません。EventBridge ルールが新しいオブジェクトごとに検証関数を呼び、次を確認します。

1. サイズが 1 バイト以上 `maxUploadBytes` 以下（多層防御。S3 がすでに強制済み）
2. 保存された `Content-Type` が許可リストにある
3. 先頭バイトが宣言された型と一致する（PNG、JPEG、PDF、GIF のシグネチャ）

受け入れたファイルは `accepted/<uuid>` にコピーし、元を削除します。拒否したファイルには `validation=rejected` タグを付けて `uploads/` に残し、ライフサイクルルールが `unprocessedExpirationDays` 日後に削除します（他の理由で検証に失敗したファイルもこれで消えます）。ユーザー投稿のコンテンツでは、このステップにマルウェアスキャン（例: Amazon GuardDuty Malware Protection for S3）を追加してください。

検証関数は `CopyObject` を使います。POST 1 回でアップロードできる最大サイズ 5 GB まで扱えます。

### 6. S3 → EventBridge は `eventBridgeEnabled` ではなく L1 で設定

`new s3.Bucket(..., { eventBridgeEnabled: true })` は `Custom::S3BucketNotifications` リソースで実装されており、Lambda 関数と `AWSLambdaBasicExecutionRole` マネージドポリシー付きのロールがスタックに追加されます（cdk-nag の IAM4 で検出されます）。CloudFormation のプロパティ `NotificationConfiguration.EventBridgeConfiguration.EventBridgeEnabled` でネイティブに同じことができるので、このパターンでは `CfnBucket` に設定しています。ユニットテスト `uses no bucket-notification custom resource` でカスタムリソースがないことを確認しています。

S3 → Lambda の直接通知ではなく EventBridge を使うことで、ルールでのプレフィックスフィルター、リトライポリシー、デッドレターキュー、後からの購読者追加が手に入ります。

### 7. SSE-KMS ではなく SSE-S3

オブジェクトは SSE-S3 で暗号化します。SSE-KMS にすると、署名付き POST に暗号化フィールドを含める必要があり、署名ロールと検証関数に `kms:GenerateDataKey`／`kms:Decrypt` が必要になり、アップロードとコピーのたびに KMS リクエストが発生します。キー単位のアクセス制御や監査が必要ならカスタマーマネージドキー（S3 バケットキー併用）を使ってください。流れは変わりません。

### 8. CORS は 1 オリジン、POST のみ

バケットの CORS ルールも HTTP API の CORS 設定も、`allowedOrigin` と `POST` だけを許可します。CORS はアクセス制御ではありません（curl は無視します）が、訪問者のブラウザから他のサイトがこの API とバケットを使うことは防げます。アクセス制御は署名付きポリシー（と後述のオーソライザー）が担います。

### 9. 意図的に入れていないもの

- **認証。** curl で試せるよう `POST /uploads` は開いています。実運用の前にルートへ JWT オーソライザーを付け（`cognito-apigw-auth` 参照）、キーにユーザー ID を含めてください（`uploads/<user>/<uuid>`）。
- **サーバーアクセスログ。** 各アップロードは EventBridge イベントと検証関数のログで確認できます。全リクエストの記録が必要ならログバケットか CloudTrail の S3 データイベントを追加してください。

## ⚙️ パラメータ

`parameters/dev-params.ts` → `presignedUpload`:

| 名前 | 既定値 | 説明 |
|---|---|---|
| `allowedOrigin` | `https://app.example.com` | API とバケットの CORS で許可する唯一のブラウザオリジン |
| `allowedContentTypes` | `image/png`, `image/jpeg`, `application/pdf` | クライアントが要求できる Content-Type |
| `maxUploadBytes` | 10 MiB | `content-length-range` と検証関数の上限 |
| `presignExpirySeconds` | 300 | 署名付き POST の有効期間 |
| `unprocessedExpirationDays` | 3 | `uploads/` に残ったオブジェクトを削除するまでの日数 |
| `abortIncompleteMultipartUploadDays` | 1 | 未完了のマルチパートアップロードを中止するまでの日数 |
| `apiRateLimit` / `apiBurstLimit` | 10 / 20 | HTTP API ステージのスロットリング |
| `logRetentionDays` | 14 | Lambda とアクセスログの保持期間 |

## 💰 コスト

ap-northeast-1 での月額の **概算です**（料金ページで確認してください）。1 MB のファイルを 10,000 件アップロードし、1 か月保持する場合。

| 項目 | 目安 |
|---|---|
| HTTP API: 10,000 リクエスト | $0.02 未満 |
| Lambda: 20,000 回、256 MB arm64、短時間 | $0.05 未満（無料枠に収まることが多い） |
| S3 リクエスト: POST + COPY + DELETE + HEAD/GET | 約 $0.10 |
| S3 ストレージ: `accepted/` に約 10 GB | 約 $0.25 |
| EventBridge: デフォルトバスの S3 イベント | デフォルトバスの AWS サービスイベントは課金されない |
| CloudWatch Logs | この量なら数セント |

ファイルが溜まるにつれてストレージが支配的になります。待機中に費用がかかるのは保存済みのオブジェクトとログだけです。

## 📋 前提条件

- Node.js とリポジトリの依存関係（`infrastructure/` で `npm ci`）
- `<project>-<env>` という名前の AWS プロファイルと、ブートストラップ済みのアカウント／リージョン

## 🚀 デプロイ

```bash
cd infrastructure/workspaces/s3-presigned-url-upload
export PROJECT=example ENV=dev
npm run synth
npm run stage:deploy:all
```

## 🔍 手動で試す

```bash
API=$(aws cloudformation describe-stacks --stack-name example-dev-s3-presigned-url-upload \
  --query "Stacks[0].Outputs[?OutputKey=='ApiEndpoint'].OutputValue" --output text --profile example-dev)

# 1. 署名付き POST を取得
curl -s -X POST "$API" -H 'content-type: application/json' -d '{"contentType":"image/png"}' > /tmp/post.json
cat /tmp/post.json

# 2. アップロード: 返されたフィールドをすべて、ファイルは最後
python3 - <<'EOF'
import json, subprocess
p = json.load(open('/tmp/post.json'))
args = ['curl', '-s', '-o', '/dev/null', '-w', '%{http_code}\n']
for k, v in p['fields'].items():
    args += ['-F', f'{k}={v}']
args += ['-F', 'file=@sample.png', p['url']]
subprocess.run(args)   # 204 = 保存された
EOF

# 3. 異常系: 別の Content-Type フィールド -> 403、maxUploadBytes を超えるファイル -> 400（EntityTooLarge）
# 4. 数秒後、オブジェクトが accepted/ 配下に移る
aws s3 ls s3://<BucketName>/accepted/ --profile example-dev
```

ブラウザ側（概略）:

```js
const r = await fetch(`${api}/uploads`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ contentType: file.type }) });
const { url, fields } = await r.json();
const form = new FormData();
Object.entries(fields).forEach(([k, v]) => form.append(k, v));
form.append('file', file); // 最後のフィールドにする
await fetch(url, { method: 'POST', body: form }); // 成功時は 204 No Content
```

## 📊 実測結果

| テスト | 結果 |
| --- | --- |
| `text/html` を指定したリクエスト | API が `400` を返す |
| 正しい PNG | `204`。12秒以内に `accepted/` へ移動 |
| 中身が HTML で `image/png` と申告 | S3 は `204`。その後 `validation=rejected` タグが付き、`uploads/` に残る |
| `Content-Type` フィールドや `key` を変更 | `403 AccessDenied`（`Policy Condition failed`） |
| `maxUploadBytes` を超えるファイル / 空ファイル | `400 EntityTooLarge` / `400 EntityTooSmall` |
| 許可したオリジン / 別のオリジンからのプリフライト | `access-control-allow-origin` あり / なし |
| フォームを 285 秒後 / 310 秒後に再利用 | `204` / `403 AccessDenied`（`Policy expired`） |

- **未確認**: ライフサイクルルールによる拒否オブジェクトの削除、ルールの DLQ、実際のブラウザからのアップロード。

## 🧪 テスト

```bash
npm test            # ユニット + スナップショット + コンプライアンス
npm run test:unit
npm run test:compliance
```

### cdk-nag の抑制

| ルール | リソース | 理由 |
|---|---|---|
| AwsSolutions-S1 | UploadBucket | アップロードは EventBridge イベントと検証関数のログで確認できる。完全な監査証跡が必要ならアクセスログか CloudTrail データイベントを追加 |
| AwsSolutions-APIG4 | `POST /uploads` | サンプル（curl）用に開放。実運用前に JWT オーソライザーを追加 |
| AwsSolutions-IAM5 | 発行／検証ロールのポリシー | キーはアップロードごとにランダムなため、権限は `uploads/` と `accepted/` プレフィックスに限定 |
| AwsSolutions-SQS3 | ValidateRuleDlq | それ自体が DLQ |

## 🧹 クリーンアップ

バケットは `RemovalPolicy.DESTROY` ですが、自動では空になりません（自動削除のカスタムリソースは使っていません）。先に空にします。

```bash
aws s3 rm s3://<BucketName> --recursive --profile example-dev
npm run stage:destroy:all
```

## 📚 参考資料

- [署名付き URL を使用したオブジェクトのアップロード](https://docs.aws.amazon.com/AmazonS3/latest/userguide/PresignedUrlUploadObject.html)
- [Browser-based uploads using POST (AWS Signature Version 4)](https://docs.aws.amazon.com/AmazonS3/latest/API/sigv4-UsingHTTPPOST.html)
- [Creating a POST policy](https://docs.aws.amazon.com/AmazonS3/latest/API/sigv4-HTTPPOSTConstructPolicy.html)
- [Amazon S3 での EventBridge の使用](https://docs.aws.amazon.com/AmazonS3/latest/userguide/EventBridge.html)
- [REST API と HTTP API の選択](https://docs.aws.amazon.com/apigateway/latest/developerguide/http-api-vs-rest.html)
- [S3 での CORS の使用](https://docs.aws.amazon.com/AmazonS3/latest/userguide/cors.html)
