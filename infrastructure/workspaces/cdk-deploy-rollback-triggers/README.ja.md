*他の言語で読む:* [![🇯🇵 日本語](https://img.shields.io/badge/%F0%9F%87%AF%F0%9F%87%B5-日本語-white)](./README.ja.md) [![🇺🇸 English](https://img.shields.io/badge/%F0%9F%87%BA%F0%9F%87%B8-English-white)](./README.md)

# cdk deploy のロールバックトリガー: CloudWatch アラームでデプロイを巻き戻す - AWS CDK リファレンスアーキテクチャ

![Level 300](https://img.shields.io/badge/Level-300-blue)
![AWS CDK](https://img.shields.io/badge/AWS%20CDK-2.276-blue)
![CDK CLI](https://img.shields.io/badge/CDK%20CLI-2.1146%2B-blue)
![AWS CloudFormation](https://img.shields.io/badge/AWS%20CloudFormation-Rollback%20Triggers-E7157B)

CloudFormation は、スタックの作成・更新中とその後の指定時間、最大 5 個の CloudWatch アラームを監視し、どれかが `ALARM` になるとスタック操作全体をロールバックできます。aws-cdk CLI 2.1146.0 から、`cdk deploy` の 2 つのオプションでこれを指定できるようになりました。

```bash
cdk deploy MyStack --rollback-trigger-alarm-arns <alarm-arn-1> --rollback-trigger-alarm-arns <alarm-arn-2> --monitoring-time-minutes 15
```

このワークスペースは、この 2 つのオプションを試すための検証環境です。カナリアの Lambda 関数をトリガー付きでデプロイし、わざと壊れた版をデプロイして、操作の実行中と、完了後の監視時間中のそれぞれで CloudFormation がロールバックすることを確かめます。シナリオごとにスクリプトを実行すると、期待どおりの結果だったかを表示します。

> **デプロイ検証済み**（ap-northeast-1、2026-12-29、aws-cdk-lib 2.276.0、CLI 2.1146.0）。結果は[実測結果](#-実測結果)にまとめました。下の表で「ソース」とある行は、aws-cdk 2.1152.0 のソースで確認したものです。

![Architecture](./overview.drawio.svg)

## 📑 目次

- [2 つのオプションの挙動](#-2-つのオプションの挙動)
- [アーキテクチャ概要](#️-アーキテクチャ概要)
- [設計判断](#-設計判断)
- [シナリオ](#-シナリオ)
- [実測結果](#-実測結果)
- [コスト](#-コスト)
- [セキュリティ](#-セキュリティ)
- [前提条件](#-前提条件)
- [デプロイ](#-デプロイ)
- [テスト戦略](#-テスト戦略)
- [トラブルシューティングと制限](#-トラブルシューティングと制限)
- [クリーンアップ](#-クリーンアップ)
- [参考資料](#-参考資料)

## 🔎 2 つのオプションの挙動

[CDK CLI リファレンス](https://docs.aws.amazon.com/cdk/v2/guide/ref-cli-cmd-deploy.html)、[CloudFormation ユーザーガイド](https://docs.aws.amazon.com/AWSCloudFormation/latest/UserGuide/using-cfn-rollback-triggers.html)、[`RollbackConfiguration` API リファレンス](https://docs.aws.amazon.com/AWSCloudFormation/latest/APIReference/API_RollbackConfiguration.html)、aws-cdk 2.1152.0 のソース（`lib/cli/cli.js`、toolkit-lib の `util/cloudformation.ts` と `deploy-stack.ts`）で確認しました。

| 項目 | 挙動 | 根拠 |
|---|---|---|
| 対応 CLI | `--rollback-trigger-alarm-arns` は aws-cdk **2.1146.0** 以降。2.1145.0 にはない | npm パッケージ |
| アラーム数 | 最大 5 個。超えると synth とアカウントの解決のあと、CloudFormation を呼ぶ前にエラー（不正な ARN、180 を超える監視時間も同じ） | CLI ドキュメント、toolkit のソース |
| 複数のアラーム | **ARN ごとにオプションを繰り返す。** `--rollback-trigger-alarm-arns A B` と書くと `A` だけが保存される。`B` はエラーも警告もなく捨てられ、CloudFormation は監視しない | CLI のソース（`nargs: 1`）、このデプロイ検証で確認 |
| アラームの種類 | すべて `AWS::CloudWatch::Alarm` として送られる。CloudFormation は複合アラームも受け付けるが、CLI からは指定できない（toolkit の API ならできる） | CLI ドキュメント、ソース |
| ARN の形式 | デプロイ前に `arn:<partition>:cloudwatch:<region>:<account>:alarm:<name>` の形か検査される | toolkit のソース |
| `--monitoring-time-minutes` | 0〜180 の整数。既定 0 は操作中だけ監視。省略すると、以前のデプロイで保存された値が有効なまま残る。`--rollback-trigger-alarm-arns` なしで指定すると synth の前に CLI がエラーで止まる | CLI ドキュメント、ソース、手元で実行 |
| `none` | `--rollback-trigger-alarm-arns none`（値 1 つ、大文字小文字は区別しない）で空のトリガー一覧が送られ、保存済みのトリガーが外れる。保存済みの**監視時間は残る**ため、`--monitoring-time-minutes 0` も付ける。付けないと、監視対象がなくても以後のデプロイが毎回その時間だけ待つ | CLI ドキュメント、ソース、このデプロイ検証で確認 |
| オプションを省略 | CLI はロールバック設定を送らず、CloudFormation は**スタックに保存済みのトリガーを使い続ける** | CLI のソース、API リファレンス |
| 変更のないスタック | テンプレートとロールバック設定が変わらないスタックは `cdk deploy` がスキップする。ロールバック設定だけの変更は**反映される**。スタックの更新が走り、監視時間だけ待ってから、新しいトリガーが保存される | toolkit のソース、このデプロイ検証で確認 |
| `cdk.json` | `cdk.json` からは読まれない。CLI は 2 つの値をコマンドラインからだけ受け取る | CLI のソース（`args.rollbackTriggerAlarmArns`）。ドキュメントに記載なし |
| 複数スタック | コマンドが選択した**すべてのスタック**に適用される | CLI のソース |
| `INSUFFICIENT_DATA` | ロールバックしない。データが途絶えたときに発火させたいアラームは、欠損データを `breaching` 扱いにする必要がある | CloudFormation ユーザーガイド |
| アラームが存在しない | スタック操作全体が失敗してロールバックする | CloudFormation ユーザーガイド、API リファレンス |
| 旧リソース | 更新で置き換えられるリソースは、監視時間がアラームなしで終わってから削除される | CloudFormation ユーザーガイド |
| `--express` | 併用についての記載なし。Express モードは既定で自動ロールバックが無効になるため、このパターンのスクリプトでは使わない | CLI ドキュメント |

## 🏗️ アーキテクチャ概要

### 主要コンポーネント

| リソース | スタック | 役割 |
|---|---|---|
| カナリア Lambda（Python、arm64） | canary-app | 毎分成功する。`FAILURE_MODE=error` のときは毎回例外を投げる |
| EventBridge ルール（`rate(1 minute)`） | canary-app | カナリアを呼び出す。`failureMode=stop` のとき無効 |
| `Custom::DeploymentDelay` とその Lambda | canary-app | カナリアの更新後に `deployDelaySeconds` 秒待ち、操作を実行中のままにする |
| Errors アラーム | alarms | 1 分間で `Errors >= 1`。欠損データは `breaching` **にしない** |
| Heartbeat アラーム | alarms | 3 分続けて `Invocations < 1`。欠損データは `breaching` |

### スタック

| スタック（`<project>-<env>-rollback-triggers-…`） | コンストラクト ID | トリガー付きでデプロイするか |
|---|---|---|
| `…-alarms` | `<Project>Alarms` | しない |
| `…-canary-app` | `<Project>CanaryApp` | する |

## 🎯 設計判断

### 1. アラームは別スタックにする

トリガーのアラームが存在しないと操作が失敗するため、カナリアのスタックを作る前にアラームが存在している必要があります。アラームはカナリアを物理名（関数名）で参照するので、2 つのスタックはエクスポートを共有しません。カナリアのスタックはアラームに触れずにロールバックでき、アラームのスタックはトリガー付きでデプロイしません。オプションは選択したすべてのスタックに適用されるため、スクリプトは常に 1 つのスタックだけを選びます（`'**/*CanaryApp'` または `'**/*Alarms'`）。

### 2. アラームは 2 つ、`treatMissingData` は別々

- **Errors** は壊れたリリースを 1〜2 分で検知します。呼び出しのない 1 分間はエラーではないので、欠損データは `notBreaching` です。
- **Heartbeat** は「何も動いていない」状態（ここではスケジュールの無効化）を検知します。データがないとアラームは `INSUFFICIENT_DATA` のままで、CloudFormation はこれを無視するため、欠損データを `breaching` にします。3 分連続で条件を満たしたら `ALARM` です（3 以上を検証）。1 分間隔のスケジュールでは呼び出しが次の期間にずれることがあり、1 期間だけのハートビートはそれだけで誤発火するためです。

### 3. 待つだけのカスタムリソース

Lambda 関数 1 つの更新は数秒で終わり、アラームが `ALARM` になるまでの時間（失敗した呼び出し、メトリクスの反映、アラームの評価）より短くなります。`Custom::DeploymentDelay` はカナリアとそのスケジュールに依存しているのでその後に実行され、壊れた版が動いている間 `deployDelaySeconds`（0〜600）秒待ちます。ECS のローリング更新が遅い状況の代わりです。ハンドラーは CloudFormation への応答を自分で返し、不正な値でも必ず応答するため、ミスがあってもカスタムリソースの 1 時間のタイムアウトを待つことはありません。ロールバック時は古いプロパティで呼ばれ、古い待ち時間（通常 0）でもう一度待ちます。

### 4. テストごとに変える値はパラメータでなく CDK コンテキスト

`failureMode`（`none` / `error` / `stop`）、`deployDelaySeconds`、`revision` はテストのたびに変わるため、`-c` で渡し、`lib/canary-settings.ts` で検証します。スクリプトは毎回新しい `revision` を渡し、テンプレートが必ず変わるようにしているので、`cdk deploy` にスキップされません。

## 🧪 シナリオ

この順に実行します。各シナリオは最初に両方のアラームが `OK` になるまで待ちます（開始時点で既に `ALARM` だった場合の挙動はドキュメントに書かれていないため）。

| # | コマンド | カナリア | トリガーのオプション | 期待する結果 |
|---|---|---|---|---|
| 0 | `baseline` | 正常 | `none`（保存済みトリガーを外す） | デプロイ成功 |
| 1 | `deploy-time` | `error`、待ち 240 秒 | アラーム 2 つ、監視 0 | `UPDATE_IN_PROGRESS` 中にロールバック |
| 2 | `monitoring` | `error`、待ちなし | アラーム 2 つ、監視 15 分 | 監視時間中にロールバック |
| 3 | `missing-data` | `stop`、待ちなし | アラーム 2 つ、監視 15 分 | Heartbeat アラーム（欠損データ = breaching）でロールバック |
| 4 | `persisted` | `error`、待ち 240 秒 | **省略** | 1〜3 で保存されたトリガーが残っているのでロールバック |
| 5 | `control` | `error`、待ち 240 秒 | `none` | ロールバック**しない**。カナリアは壊れたまま |
| 6 | `baseline` | 正常 | `none` | カナリアを元に戻す |

```bash
cd infrastructure/workspaces/cdk-deploy-rollback-triggers
export PROJECT=myproj ENV=dev   # プロファイルは myproj-dev（PROFILE=... で変更可）
./scripts/rollback-scenario.sh baseline
./scripts/rollback-scenario.sh deploy-time
./scripts/rollback-scenario.sh monitoring
./scripts/rollback-scenario.sh missing-data
./scripts/rollback-scenario.sh persisted
./scripts/rollback-scenario.sh control
./scripts/rollback-scenario.sh baseline
./scripts/rollback-scenario.sh status   # 保存済みのロールバック設定、アラームの状態、カナリアのモード
```

ロールバックを期待するシナリオは、`cdk deploy` が 0 以外で終わり、スタックが `UPDATE_ROLLBACK_COMPLETE` になり、カナリアが `FAILURE_MODE=none` に戻っていれば PASS です。`control` は、`cdk deploy` が成功し、カナリアが壊れたモードのままなら PASS です。ロールバックのイベントと理由も表示します。`DELAY` と `MONITORING` で待ち 240 秒と監視 15 分を変えられます。

スクリプトが実行するコマンドは次のような形です。

```bash
ARNS=$(aws cloudformation describe-stacks --stack-name myproj-dev-rollback-triggers-alarms \
  --query "Stacks[0].Outputs[?OutputKey=='RollbackTriggerAlarmArns'].OutputValue" --output text)

npx cdk deploy '**/*CanaryApp' -c project=myproj -c env=dev --profile myproj-dev \
  -c failureMode=error -c deployDelaySeconds=0 -c revision=r2 \
  --require-approval never \
  $(printf -- '--rollback-trigger-alarm-arns %s ' $ARNS) --monitoring-time-minutes 15
```

## 📊 実測結果

| テスト | 結果 |
|---|---|
| `deploy-time`: 壊れたカナリア、待ち240秒 | 更新開始から92秒後（2回目は約150秒後）、カスタムリソースの待機中にロールバック開始。14秒後に `UPDATE_ROLLBACK_COMPLETE` |
| `monitoring`: 壊れたカナリア、待ちなし | リソースの更新は16秒で完了。その76秒後、監視時間中にロールバック |
| `missing-data`: スケジュール停止 | 更新開始から9分4秒後に、heartbeat アラームでロールバック |
| `persisted`: オプションなし | 92秒後にロールバック。以前のデプロイのトリガーが残っていた |
| `control`: `none` | errors アラームが ALARM でもロールバックなし。カナリアは壊れたまま |
| スタックのイベント | `UPDATE_ROLLBACK_IN_PROGRESS` に `The following CloudWatch Alarms were in ALARM state: <アラーム名>` と出る |
| 監視時間中の `cdk deploy` | 待ち続ける。アラームが鳴らなければ、監視時間が終わってから戻る（10分の設定で10分24秒）。その間、新しい表示はない。ロールバックすると `UPDATE_ROLLBACK_COMPLETE` を表示して終了コード 1 で終わる |
| CloudFormation の確認間隔 | 約30秒ごと（CloudTrail の `DescribeAlarms`）。アラームの変化から5〜30秒で反応 |

- **`--rollback-trigger-alarm-arns` は ARN ごとに指定してください。** スクリプトの最初の版は、1つのオプションに2つの ARN を並べていました。保存されたのは errors アラームだけで、監視時間中に heartbeat アラームが ALARM になっても、壊れたデプロイが成功しました。現在のスクリプトは、保存されたトリガーの数を表示します。
- **欠損データの検知は遅れます。** heartbeat アラームの条件は3分間の欠損ですが、ALARM になったのは最後の実行から約8分後でした。CloudWatch が古いデータポイントも参照するためです。監視時間が10分では余裕が少ないので、既定を15分にしています。
- **未確認**: 開始時点で既に ALARM の場合、複合アラーム、3つ以上のアラーム、`--express`。

## 💰 コスト

標準解像度の CloudWatch アラーム 2 個（アラーム 1 個・1 か月単位の課金）、128 MB のカナリア呼び出しが月に約 44,000 回（通常は Lambda の無料利用枠内）、テストごとに数回の待ち用関数の呼び出し、7 日分のログです。テストが終わったらスタックを削除してください。最新の料金は [CloudWatch](https://aws.amazon.com/cloudwatch/pricing/) と [Lambda](https://aws.amazon.com/lambda/pricing/) の料金ページを参照してください。

## 🔒 セキュリティ

- Lambda 関数ごとにロールを分け、自分のロググループへの書き込みだけを許可しています（ロググループ ARN の `:*` は CDK Nag のテストで承認しています）。
- アラームにはアクションを付けていません。状態を読むのは CloudFormation だけで、デプロイの認証情報（CDK ではブートストラップの CloudFormation 実行ロール）で読みます。
- カナリアはデータを扱いません。`failureMode=error` は例外を投げるだけです。

## 📋 前提条件

- aws-cdk CLI **2.1146.0 以降**（スクリプトが `npx cdk --version` で確認します）
- ブートストラップ済みのアカウントと `<project>-<env>` という名前のプロファイル（または `PROFILE` を指定）
- スクリプト用の AWS CLI v2

## 🚀 デプロイ

```bash
cd infrastructure && npm ci          # 全ワークスペースの依存関係
cd workspaces/cdk-deploy-rollback-triggers
PROJECT=myproj ENV=dev ./scripts/rollback-scenario.sh baseline
```

自分のパイプラインで使う場合は、先にアラームをデプロイし、アプリのスタックだけに `cdk deploy <app stack> --rollback-trigger-alarm-arns ...` を実行します。毎回同じ一覧を渡すか、保存済みのトリガーに任せて外したいときに `none` を渡します。トリガーのオプションだけの変更も反映されます。

## 🧪 テスト戦略

```bash
npm test                    # ユニット + スナップショット + コンプライアンス
npm run test:unit           # 設定値の検証、リソース、順序、アラームの設定
npm run test:snapshot       # アラームのスタック、失敗モードごとのカナリアのスタック
npm run test:compliance     # 両スタック・全失敗モードで CDK Nag AwsSolutions
```

## 🔧 トラブルシューティングと制限

| 症状 | 原因 |
|---|---|
| オプションが認識されない | CLI が 2.1146.0 より古い |
| `--monitoring-time-minutes requires --rollback-trigger-alarm-arns` | 監視時間だけを指定した |
| トリガーのオプションなしの `cdk deploy` でロールバックした | 以前のデプロイで保存されたトリガーが残っている。`--rollback-trigger-alarm-arns none` を渡す |
| アラームにデータがないのにロールバックしない | アラームが `INSUFFICIENT_DATA`。欠損データを `breaching` にする |
| アラームのスタックまでロールバックした | アプリのスタックと一緒に選択した（`--all` など） |
| リソースの更新が終わっているのに、毎回数分待たされる | 保存済みの監視時間が残っている（`none` ではリセットされない）。`--rollback-trigger-alarm-arns none --monitoring-time-minutes 0` を渡す |
| 1つ目のアラームでしかロールバックしない | 1つの `--rollback-trigger-alarm-arns` に複数の ARN を並べている。ARN ごとにオプションを繰り返す |

## 🧹 クリーンアップ

```bash
npx cdk destroy '**' -c project=myproj -c env=dev --profile myproj-dev
```

## 📚 参考資料

- [cdk deploy（AWS CDK CLI リファレンス）](https://docs.aws.amazon.com/cdk/v2/guide/ref-cli-cmd-deploy.html)
- [Roll back your CloudFormation stack on alarm breach with rollback triggers](https://docs.aws.amazon.com/AWSCloudFormation/latest/UserGuide/using-cfn-rollback-triggers.html)
- [RollbackConfiguration（CloudFormation API リファレンス）](https://docs.aws.amazon.com/AWSCloudFormation/latest/APIReference/API_RollbackConfiguration.html)
