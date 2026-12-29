# KMS・Secrets Manager・Parameter Store の基本 — 設定値とシークレットをどこに置くか

*Read this in other languages:* [![🇯🇵 日本語](https://img.shields.io/badge/%F0%9F%87%AF%F0%9F%87%B5-日本語-white)](./README.ja.md) [![🇺🇸 English](https://img.shields.io/badge/%F0%9F%87%BA%F0%9F%87%B8-English-white)](./README.md)

![Level 200](https://img.shields.io/badge/Level-200-blue?style=flat-square)
![Services](https://img.shields.io/badge/Services-KMS%20%7C%20Secrets%20Manager%20%7C%20Parameter%20Store%20%7C%20Lambda-orange?style=flat-square)

> **デプロイ検証済み**（ap-northeast-1、2026-12-29）。結果は[実測結果](#-実測結果)にまとめました。

アプリケーションには、Git に入れてはいけない値（パスワード、API トークン）と、単なる設定値（ログレベル、フィーチャーフラグ）があります。このパターンはそれぞれを適切な場所に置き、Lambda 関数が最小権限で読み出す方法を示します。

- 自動ローテーションとエイリアスを持つ **カスタマー管理 KMS キー** と、そのキーポリシーの本当の意味
- **デプロイ時に AWS がパスワードを生成する** **Secrets Manager シークレット**（上記キーで暗号化）
- 標準層とアドバンスド層の **Parameter Store** String パラメータと、CDK で **SecureString** を作れない理由
- SDK＋メモリキャッシュ、またはオプションの **Parameters and Secrets Lambda Extension** で値を読む Python **Lambda 関数**
- **アンチパターン**: Lambda 環境変数や CloudFormation パラメータにシークレットを入れること、そして CDK がそれをどう止めるか

## 🏗️ アーキテクチャ概要

![構成図](./overview.png)

```text
                         ┌──────────────────────────────────────────────┐
                         │ KMS カスタマー管理キー                        │
                         │   alias/<project>-<env>-app-config           │
                         │   ローテーション: keyRotationPeriodDays ごと  │
                         └───────────────▲──────────────────────────────┘
                                         │ 暗号化
 ┌───────────────────────────────────────┴───────┐   ┌─────────────────────────────────────────────┐
 │ Secrets Manager                               │   │ Parameter Store                             │
 │   <project>-<env>/app/credentials             │   │   /<project>/<env>/app/log-level    String  │
 │   {"username": "app_user",                    │   │                         （標準層）           │
 │    "password": <デプロイ時に生成>}             │   │   /<project>/<env>/app/feature-flags String │
 └───────────────────────▲───────────────────────┘   │                         （アドバンスド層）   │
                         │ GetSecretValue            │   [SecureString: CLI で作成し              │
                         │ （kms:Decrypt は           │    名前でインポート — オプション]            │
                         │  Secrets Manager 経由のみ）└─────────────────▲───────────────────────────┘
                         │                                             │ GetParameter
                 ┌───────┴─────────────────────────────────────────────┴───────┐
                 │ Lambda <project>-<env>-config-reader (Python 3.15)          │
                 │   環境変数: SECRET_ARN, PARAMETER_NAMES（識別子のみ・値なし）  │
                 │   SDK＋300 秒のメモリキャッシュ、または Parameters and      │
                 │   Secrets Lambda Extension レイヤー（オプション）           │
                 │   返すのはメタデータのみ（キー名・パスワード長）             │
                 └─────────────────────────────────────────────────────────────┘
```

### 主なコンポーネント

| コンポーネント | 役割 |
| --- | --- |
| `AppConfigKey`（`kms.Key`） | 自動ローテーション・ローテーション期間指定・7 日の削除待機期間を持つカスタマー管理キー |
| `AppSecret`（`secretsmanager.Secret`） | JSON シークレット `{username, password}`。パスワードは Secrets Manager が生成 |
| `LogLevelParameter` | 標準層の String パラメータ（無料） |
| `FeatureFlagsParameter` | JSON を保持するアドバンスド層の String パラメータ（オプション・有料） |
| `ConfigReader`（`lambda.Function`） | シークレットとパラメータを読み、メタデータだけを返すインライン Python |
| `ConfigReaderRole` | 明示的なロール: 自分のロググループへの書き込み、このシークレットとこれらのパラメータの読み取りのみ |

## 🎯 設計判断

### 1. キーポリシーの root ステートメントは「IAM への委任」

`kms.Key` に `policy` を渡していないので、CDK はデフォルトのキーポリシーを書きます。`arn:aws:iam::<account>:root` に `kms:*` を許可する 1 ステートメントです。これは **アカウント内の全ユーザーにキーを使わせる設定ではありません**。このアカウントの **IAM ポリシー** でキーへのアクセスを許可できるようにする、という意味です。ロールがキーを使えるのは、そのロール自身のポリシー（または別のキーポリシーステートメント）が許可したときだけです。このステートメントがないと、キーポリシーに名前のあるプリンシパルしかキーを使えず、そのプリンシパルが削除されるとキーを管理できなくなります。

synth されたテンプレートでは、デフォルトのステートメントに加えて Construct が追加するものも確認できます。

- `encryptionKey` を指定した `secretsmanager.Secret` は、条件 `kms:ViaService = secretsmanager.<region>.amazonaws.com` 付きでアカウントプリンシパル向けのステートメントを追加します。
- `secret.grantRead(role)` は `kms:Decrypt` を **キーポリシー側にロール ARN で** 追加します（これも Secrets Manager 経由のみ）。ロール自身にはこのシークレットに対する `secretsmanager:GetSecretValue` と `DescribeSecret` だけが付きます。ロールは、このキーで暗号化された別のデータに対して直接 `kms:Decrypt` を呼べません。

### 2. シークレットは Secrets Manager が生成し、コードには何も置かない

`generateSecretString` に `secretStringTemplate: {"username": ...}` と `generateStringKey: "password"` を指定すると、スタック作成時に Secrets Manager がパスワードを生成します。テンプレートに入るのはユーザー名と生成ルールだけです（ユニットテスト `no secret value is in the template` で `SecretString` が無いことを確認）。`SecretValue.unsafePlainText('...')` やリテラルは使わないでください。値が Git、`cdk.out`、CloudFormation テンプレートに残ります。

### 3. Parameter Store は設定値用。ここに SecureString がない理由

CloudFormation の `AWS::SSM::Parameter` は `String` と `StringList` しかサポートしていないため、CDK では `SecureString` を作れません。Parameter Store に置く必要があるシークレットは次の手順で扱います。

1. まずこのスタックをデプロイします（キーが作られます）。
2. シェル履歴に残らないよう端末から読み込んで、CLI で値を登録します。

   ```bash
   read -rs API_TOKEN
   aws ssm put-parameter --name /example/dev/app/api-token --type SecureString \
     --key-id alias/example-dev-app-config --value "$API_TOKEN" --profile example-dev
   unset API_TOKEN
   ```

3. `existingSecureStringParameterName: '/example/dev/app/api-token'` を設定して再デプロイします。スタックは `ssm.StringParameter.fromSecureStringParameterAttributes(..., { encryptionKey })` でインポートし、`grantRead` でロールにそのパラメータへの `ssm:GetParameter*` とキーへの `kms:Decrypt` を付与します。

SecureString をリソースのプロパティに渡したい場合は、CloudFormation の動的参照 `{{resolve:ssm-secure:...}}`（`cdk.SecretValue.ssmSecure()`）が使えますが、対応しているプロパティに限られます。生成やローテーションが必要なら Secrets Manager を選びます。

### 4. 標準層とアドバンスド層

標準層は無料で、値は 4 KB まで。アドバンスド層（1 パラメータあたり月 0.05 USD）は 8 KB まで保持でき、パラメータポリシー（有効期限・通知）に対応し、AWS RAM で他アカウントと共有できます。標準層からアドバンスド層への変更はできますが、アドバンスド層から標準層には戻せません（削除して作り直します）。理由があるときだけアドバンスド層を使い、`createAdvancedParameter: false` にすればこのパターンでも作成しません。

### 5. 関数に渡すのは識別子だけで、値は渡さない

環境変数には `SECRET_ARN` と `PARAMETER_NAMES` だけを入れます。関数は実行時に値を取得するので、シークレットのローテーションやパラメータの変更は再デプロイなしで反映され、関数の設定を読める人にもシークレットは見えません。関数が返す・ログに出すのはメタデータ（キー名・パスワード長）だけです。

値の読み方は 2 通りです。

- **SDK＋メモリキャッシュ**（デフォルト）。boto3 クライアントと TTL 300 秒の dict キャッシュをハンドラーの外に置くので、ウォームスタートでは API を再度呼びません。
- **AWS Parameters and Secrets Lambda Extension**（`useParamsAndSecretsExtension: true`）。CDK の `paramsAndSecrets` プロパティが、スタックのリージョン用のレイヤーを追加し、`PARAMETERS_SECRETS_EXTENSION_HTTP_PORT`（2773）・キャッシュサイズ・TTL を設定します。コードは `X-Aws-Parameters-Secrets-Token` ヘッダー付きで `http://localhost:2773/...` を呼びます。拡張機能は関数自身の認証情報を使うため、同じ IAM 付与でどちらの方式も動きます。

### 6. `AWSLambdaBasicExecutionRole` ではなく明示的なロール

ロールにはマネージドポリシーを付けません。`logGroup.grants.write(role)` で、関数専用のロググループ（保持期間付きで作成）への `logs:CreateLogStream` と `logs:PutLogEvents` だけを許可します。`grantRead` と合わせても、ロールのポリシーに `Resource: "*"` も直接の KMS 権限もありません（どちらもユニットテストで確認）。

### 7. アンチパターンと CDK による検出

| アンチパターン | 問題点 |
| --- | --- |
| Lambda の **環境変数** にシークレット | `lambda:GetFunctionConfiguration` やコンソールにアクセスできる人に平文が見える。ローテーションに再デプロイが必要。リテラルなら Git とテンプレートにも残る |
| `secret.secretValue.unsafeUnwrap()` を環境変数に渡す | CDK は動的参照 `{{resolve:secretsmanager:...}}` を書き、CloudFormation がデプロイ時に解決して **平文** を関数の設定に保存する |
| シークレットを **CloudFormation パラメータ** で渡す（`NoEcho` でも） | 値が CLI・CI ログ・シェル履歴を通る。テンプレートが `Metadata`・`Outputs` や表示されるリソースプロパティにコピーした箇所は `NoEcho` でもマスクされない。ローテーションはスタック更新になる |
| `cdk.json`・コンテキスト・`parameters/*.ts` にシークレット | Git にコミットされ、`cdk.out` にもコピーされる |

このワークスペースの `cdk.json` で有効にしているフィーチャーフラグ `@aws-cdk/core:checkSecretUsage` により、`SecretValue` を環境変数に入れると synth が失敗します。

```text
Synthing a secret value to Resources/.../Properties/environment/variables/DB_PASSWORD.
Using a SecretValue here risks exposing your secret. ...
```

ユニットテスト `Anti-pattern: a secret value in an environment variable` で両方の挙動を確認しています。フラグがあると synth が失敗し、`unsafeUnwrap()` を使うとエラーは消えて動的参照が書かれます。

## 📊 Secrets Manager と Parameter Store の比較

| | Secrets Manager | Parameter Store（標準層） | Parameter Store（アドバンスド層） |
| --- | --- | --- | --- |
| 料金（保存） | 1 シークレットあたり月 0.40 USD | 無料 | 1 パラメータあたり月 0.05 USD |
| 料金（API） | 10,000 回あたり 0.05 USD | 標準スループットは無料。高スループットは有料 | 10,000 回あたり課金 |
| 値の最大サイズ | 64 KB | 4 KB | 8 KB |
| 暗号化 | 常に KMS（AWS 管理キーまたはカスタマー管理キー） | `SecureString` は KMS。`String` は自分のキーでは暗号化されない | 標準層と同じ |
| パスワード生成 | あり（`GenerateSecretString`） | なし | なし |
| ローテーション | 組み込み（ローテーション Lambda、一部サービスはマネージドローテーション） | なし（パラメータポリシーは期限切れ・通知のみ） | 同左 |
| クロスアカウント | リソースポリシー＋カスタマー管理キー（AWS 管理キーはクロスアカウント不可） | 不可 | AWS RAM で共有 |
| マルチリージョン | レプリカシークレット | なし | なし |
| CloudFormation で作成 | 可 | `String` / `StringList` のみ | `String` / `StringList` のみ |

**目安:** ローテーションや共有が必要な認証情報 → Secrets Manager。単なる設定値 → Parameter Store 標準層。ローテーション不要の小さなシークレットでコストを抑えたい → CloudFormation の外で作る `SecureString`。

## 💰 コスト（概算、ap-northeast-1、月額）

| 項目 | 概算 |
| --- | --- |
| KMS カスタマー管理キー | 1.00 USD（最初の 2 回のローテーションでそれぞれキーマテリアル分 1.00 USD 追加） |
| Secrets Manager シークレット | 0.40 USD |
| Parameter Store アドバンスド層パラメータ | 0.05 USD（`createAdvancedParameter: false` なら 0） |
| API 呼び出し・Lambda・CloudWatch Logs | テスト実行程度なら 0.10 USD 未満 |
| **合計** | 当初は **月 1.5 USD 程度** |

あくまで概算です。最新の料金は AWS の料金ページで確認してください。

## 📋 前提条件

- Node.js 24、AWS CDK CLI、`<project>-<env>` という名前の AWS CLI プロファイル
- ブートストラップ済みのアカウント/リージョン（`npm run bootstrap`）

## 🚀 デプロイ

```bash
cd infrastructure
npm ci
cd workspaces/kms-secrets-parameter-basics
export PROJECT=example ENV=dev
npm run synth
npm run stage:deploy:all
```

結果の確認（関数はメタデータだけを返します）:

```bash
aws lambda invoke --function-name example-dev-config-reader --profile example-dev /tmp/out.json && cat /tmp/out.json
# {"source": "sdk", "secretKeys": ["password", "username"], "passwordLength": 32, "parameters": {...}}

# 本当に必要なときだけシークレットの値を確認
aws secretsmanager get-secret-value --secret-id example-dev/app/credentials --profile example-dev --query SecretString
```

## 📊 実測結果

| テスト | 結果 |
| --- | --- |
| `config-reader` の呼び出し | `source: sdk`、2つのキー名、`passwordLength: 32`、2つのパラメータの値が返る |
| 2回目の呼び出し（キャッシュヒット） | 1.74 ms（1回目は 280 ms、別に初期化 425 ms） |
| 関数のログ | `configuration loaded` とプラットフォームの行だけで、シークレットの値は出ない |
| キーのローテーション | 有効、365日 |
| パラメータの階層 | `log-level` は Standard、`feature-flags` は Advanced |
| シークレットの暗号化 | `describe-secret` でカスタマーマネージドキーを確認 |

- **未確認**: Lambda 拡張レイヤーを使う構成、SecureString の取り込み、キーが実際にローテーションされた後の動作。

## 🧪 テスト

```bash
npm test -w workspaces/kms-secrets-parameter-basics
```

| テスト | 確認内容 |
| --- | --- |
| `test/unit/kms-secrets-parameter-basics.test.ts` | キーのローテーションとキーポリシー、シークレットの生成と暗号化、パラメータの層、最小権限のロールポリシー、環境変数が識別子のみであること、拡張機能レイヤーと SecureString インポートのバリエーション、2 つのアンチパターン |
| `test/compliance/cdk-nag.test.ts` | デフォルトパラメータと全オプション有効時の AwsSolutions |
| `test/snapshot/snapshot.test.ts` | テンプレートとリソース数 |

## ⚙️ パラメータ

| パラメータ | デフォルト（dev） | 説明 |
| --- | --- | --- |
| `keyRotationPeriodDays` | 365 | キーの自動ローテーション期間（90〜2560） |
| `keyPendingWindowDays` | 7 | キー削除までの待機期間（7〜30） |
| `destroyOnRemoval` | true | スタック削除時にキー・シークレット・パラメータを削除。本番では `false` |
| `secretUsername` | `app_user` | シークレット JSON に入れるユーザー名（シークレットではない） |
| `passwordLength` | 32 | 生成するパスワードの長さ |
| `logLevel` | `INFO` | 標準層パラメータの値 |
| `createAdvancedParameter` | true | アドバンスド層パラメータを作成する |
| `featureFlags` | `{newCheckout: false, darkMode: true}` | アドバンスド層パラメータに保存する JSON |
| `useParamsAndSecretsExtension` | false | Parameters and Secrets Lambda Extension レイヤーを追加する |
| `existingSecureStringParameterName` | （未設定） | CLI で作成した SecureString。読み取り権限を付与する |
| `logRetentionDays` | 14 | 関数のロググループの保持期間 |

cdk-nag の抑制: シークレットの `AwsSolutions-SMG4`（ローテーション未設定）。ローテーションには、利用側システムのパスワードを変更する関数が必要なためです。ローテーションは `secrets-rotation-aurora` パターンを参照してください。

## 🧹 クリーンアップ

```bash
npm run stage:destroy:all
```

- `destroyOnRemoval: true` の場合、キーは `keyPendingWindowDays` 後の **削除がスケジュール** されます（その間は使えず、`aws kms cancel-key-deletion` で復元可能）。シークレットも削除されます。同じ名前のシークレットがまだ予約されていて再デプロイが失敗する場合は、`aws secretsmanager describe-secret --secret-id example-dev/app/credentials` で確認し、削除予定であれば `aws secretsmanager delete-secret --secret-id example-dev/app/credentials --force-delete-without-recovery` で削除します。
- CLI で作成した SecureString はスタックに含まれません。キーが削除される **前に** `aws ssm delete-parameter` で削除してください。キー削除後は復号できなくなります。

## 📚 参考資料

- [AWS KMS のデフォルトキーポリシー](https://docs.aws.amazon.com/kms/latest/developerguide/key-policy-default.html)
- [AWS KMS キーのローテーション](https://docs.aws.amazon.com/kms/latest/developerguide/rotate-keys.html)
- [AWS Secrets Manager とは](https://docs.aws.amazon.com/secretsmanager/latest/userguide/intro.html)
- [AWS Lambda 関数で Secrets Manager のシークレットを使う（Parameters and Secrets Lambda Extension）](https://docs.aws.amazon.com/secretsmanager/latest/userguide/retrieving-secrets_lambda.html)
- [AWS Systems Manager Parameter Store](https://docs.aws.amazon.com/systems-manager/latest/userguide/systems-manager-parameter-store.html)
- [パラメータの層の管理](https://docs.aws.amazon.com/systems-manager/latest/userguide/parameter-store-advanced-parameters.html)
- [AWS::SSM::Parameter（CloudFormation）](https://docs.aws.amazon.com/AWSCloudFormation/latest/TemplateReference/aws-resource-ssm-parameter.html)
- [動的参照で他サービスに保存された値を取得する](https://docs.aws.amazon.com/AWSCloudFormation/latest/UserGuide/dynamic-references.html)
- [AWS CDK — Secrets Manager](https://docs.aws.amazon.com/cdk/api/v2/docs/aws-cdk-lib.aws_secretsmanager-readme.html)
