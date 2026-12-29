# CloudWatch Alarms & Dashboard Basics — メトリクス・アラーム・ログ・ダッシュボードを小さなスタックで学ぶ

*Read this in other languages:* [![🇯🇵 日本語](https://img.shields.io/badge/%F0%9F%87%AF%F0%9F%87%B5-日本語-white)](./README.ja.md) [![🇺🇸 English](https://img.shields.io/badge/%F0%9F%87%BA%F0%9F%87%B8-English-white)](./README.md)

![Level 100](https://img.shields.io/badge/Level-100-green?style=flat-square)
![Services](https://img.shields.io/badge/Services-CloudWatch%20%7C%20CloudWatch%20Logs%20%7C%20SNS%20%7C%20KMS%20%7C%20Lambda-orange?style=flat-square)

> **デプロイ検証済み**（ap-northeast-1、2026-12-29）。結果は[実測結果](#-実測結果)にまとめました。

多くの AWS サービスは無料で CloudWatch にメトリクスを送っていますが、アラームを作らない限り異常には誰も気付けません。しかもアラームの設定（期間・評価期間・アラームに必要なデータポイント数・欠損データの扱い）次第で、無駄に起こされるか、肝心なときに鳴らないかが決まります。このパターンでは、カスタムメトリクスと JSON ログを出す小さな Python の Lambda 関数を 1 つ作り、CloudWatch の基本部品を種類ごとに 1 つずつ載せます。

このパターンで学べること:

- アラームの判定方法: **period**、**evaluationPeriods**、**datapointsToAlarm**（「N 回中 M 回」）
- **treatMissingData** の 4 つの選択肢と、アラームごとの使い分け
- **静的しきい値**、**メトリクス数式**（エラー率 %）、**異常検出（Anomaly Detection）** のアラーム
- `PutMetricData` を使わずに**カスタムメトリクス**を作る方法: **Embedded Metric Format（EMF）** と**ログのメトリクスフィルター**
- **ALARM と OK** の通知を**暗号化した SNS トピック**に送る方法（AWS マネージドキーが使えない理由）
- **Logs Insights クエリ**の保存と、グラフ・単一値・アラーム状態・ログクエリのウィジェットを持つ**ダッシュボード**

## 🏗️ アーキテクチャ概要

![構成図](./overview.png)

```text
  EventBridge ルール（rate 1 分）
        │
        ▼
  Lambda 関数（python3.15, arm64）── stdout: JSON 行 ──> ロググループ /aws/lambda/<project>-<env>-cw-sample（14 日）
        │                                                    │                │
        │ AWS/Lambda メトリクス              EMF ドキュメント ──┘                │ メトリクスフィルター { $.level = "ERROR" }
        │ (Invocations, Errors, Duration)    => カスタムメトリクス OrdersProcessed │ => カスタムメトリクス ErrorLogLines
        ▼                                       ▼                              ▼
  ┌─────────────────────────────── CloudWatch アラーム（5 分間隔、3 回中 2 回）───────────────────────────────┐
  │ errors            Sum(Errors) >= 5                               欠損: notBreaching                      │
  │ error-rate        IF(inv > 0, 100*errors/inv, 0) >= 20 %         欠損: notBreaching  （メトリクス数式）     │
  │ duration-anomaly  Avg(Duration) > ANOMALY_DETECTION_BAND(m0, 2)  欠損: ignore        （異常検出）          │
  │ error-log-lines   Sum(ErrorLogLines) >= 5                        欠損: notBreaching  （メトリクスフィルター）│
  │ no-orders         Sum(OrdersProcessed) < 1                       欠損: breaching     （ハートビート）       │
  └──────────────────────────────────────────┬──────────────────────────────────────────────────────────────┘
                                             │ ALARM と OK のアクション
                                             ▼
                       SNS トピック（KMS CMK、SSL のみ）──> メール（任意）

  Logs Insights クエリ定義 "<project>-<env>/cw-basics/recent-errors"
  ダッシュボード "<project>-<env>-cw-basics": テキスト | アラーム状態 | グラフ（異常検出バンド付き）| 単一値 | ログクエリ表
```

### 主なコンポーネント

| コンポーネント | 役割 |
| --- | --- |
| `Function` | サンプルのワークロード。EMF ドキュメントと JSON ログ行を出力し、`sampleErrorPercent` % の呼び出しでわざと失敗する。非同期リトライは 0 にして、スケジュール 1 回 = 1 呼び出しとして数える |
| `SampleTrafficRule` | 1 分ごとに関数を呼び出す EventBridge ルール。メトリクスが常にデータを持つようにする |
| `LogGroup` | 関数専用のロググループ（保持 14 日） |
| `ErrorLogLinesFilter` | メトリクスフィルター: ERROR のログ行 1 行ごとに `ErrorLogLines` のデータポイントを 1 つ（デフォルト値 0） |
| 5 つの `Alarm` | 静的・メトリクス数式・異常検出・メトリクスフィルター・ハートビートのアラーム。すべて ALARM と OK のアクション付き |
| `AlarmTopic` + `AlarmTopicKey` | CloudWatch が使えるカスタマーマネージド KMS キーで暗号化した SNS トピック |
| `ErrorLogQuery` | 保存済みの Logs Insights クエリ（コンソールの「保存したクエリ」に表示される） |
| `Dashboard` | よく使う 5 種類のウィジェットを並べたダッシュボード |

## 🎯 設計判断

### 1. period・evaluationPeriods・datapointsToAlarm:「N 回中 M 回」

アラームは **period**（ここでは 5 分）ごとに 1 つのデータポイントを評価します。直近 **N = evaluationPeriods** 個のデータポイントを見て、そのうち **M = datapointsToAlarm** 個がしきい値を超えたら `ALARM` になります。このパターンは **3 回中 2 回** です。

| 設定 | 効果 |
| --- | --- |
| 1 回中 1 回 | 最も速いが、5 分間が 1 回悪いだけで通知される（うるさい） |
| 3 回中 3 回 | 静かだが、15 分連続で超えないと鳴らず、1 回でも正常な期間があるとリセットされる |
| **3 回中 2 回** | 一時的なスパイクは許容し、本当の問題なら 10〜15 分で鳴る |

アラームまでの時間はおおよそ最短 `period × M`、最長 `period × N` です。この組み合わせは synth 時に検証します（`datapointsToAlarm` は 1 以上 `evaluationPeriods` 以下）。比較しやすいよう全アラームで同じ値を使っていますが、実運用ではアラームごとに決めてください。

### 2. treatMissingData はアラームごとに選ぶ

「欠損」とは、ある期間にメトリクスのデータポイントがないことです。その意味はメトリクスによって違うので、アラームごとに明示しています。

| 値 | 欠損データの扱い | このパターンでの用途 |
| --- | --- | --- |
| `notBreaching` | 正常とみなす | `errors`、`error-rate`、`error-log-lines`: 呼び出しがなければエラーもない |
| `breaching` | 異常とみなす | `no-orders`: ハートビート。データがないこと**自体**が問題（ジョブが止まった） |
| `ignore` | 判定に使わず、現在の状態を維持 | `duration-anomaly`: アイドル中は判定すべき実行時間がない |
| `missing`（デフォルト） | 判定に使わず、N 個すべて欠損なら `INSUFFICIENT_DATA` | 使わない: `INSUFFICIENT_DATA` のままだと ALARM も OK もアクションが送られない |

`Errors` などの Lambda メトリクスは関数が動いたときにしか送られないため、デフォルト（`missing`）のままだとアイドル中の関数のアラームは `INSUFFICIENT_DATA` になり、ダッシュボード上で「動いていない」ように見えます。

### 3. エラー数とエラー率: 静的アラームとメトリクス数式アラーム

`errors` は絶対数（`Sum(Errors) >= 5`）でアラームを出します。このしきい値は両端で外れます。10 回中 5 回のエラーは深刻ですが、10 万回中 5 回なら問題になりません。`error-rate` はメトリクス数式で割り算します: `IF(invocations > 0, 100 * errors / invocations, 0)`。`IF()` はアイドル時のゼロ除算を避けるためです。テンプレートでは 2 つの入力メトリクスが `ReturnData: false` になり、数式だけがデータを返し、アラームはそれを評価します。

### 4. 「正常値」が固定でないなら異常検出

実行時間はコードと入力に左右されるため、固定のしきい値は当て推量になります。`AnomalyDetectionAlarm` は CloudWatch にメトリクスの履歴から期待される範囲（バンド）を学習させ、平均実行時間がバンドを**上回った**ときだけアラームにします（`GreaterThanUpperThreshold`。速くなるのは問題ではない）。テンプレート上は `Threshold` の代わりに `ThresholdMetricId` が `ANOMALY_DETECTION_BAND(m0, 2)` を指し、`AWS::CloudWatch::AnomalyDetector` リソースは別に作られません（モデルはアラームのために作られます）。モデルが役に立つには履歴が必要なので、デプロイ後しばらく（数時間〜数日）は当てにならないと考えてください。バンド幅（`durationAnomalyBandWidth`、標準偏差の数）はパラメータで、2 がコンソールのデフォルトです。

### 5. PutMetricData を使わないカスタムメトリクス: EMF とメトリクスフィルター

- **Embedded Metric Format**: 関数は `_aws.CloudWatchMetrics` セクションを持つ JSON を出力し、CloudWatch Logs がそのログ行から `OrdersProcessed`（ディメンション `Service=orders`）を取り出します。関数には `cloudwatch:PutMetricData` 権限も追加の API 呼び出しも不要で、実行ロールは自分のロググループへの書き込みしかできません（ユニットテストで確認）。
- **メトリクスフィルター**: ロググループに `{ $.level = "ERROR" }` を設定し、ERROR 行ごとに `ErrorLogLines` のデータポイントを作ります。`defaultValue: 0` により、一致しないログイベントでは 0 が送られるため、関数がログを出している限りメトリクスにデータがあります。メトリクスフィルターは作成後に取り込まれたログだけを対象にし、過去分は遡りません。

関数は JSON 行を自分で出力し（`print(json.dumps(...))`）、Lambda のログ形式はデフォルトのテキストのままにして、各行が出力したとおりに CloudWatch Logs に届くようにしています。

### 6. ハートビートアラーム: 「何も起きない」をアラームにする

`no-orders` はカスタムメトリクス `OrdersProcessed < 1` を `treatMissingData: breaching` で監視します。スケジュールが無効になったり関数が報告しなくなったりするとデータが止まり、アラームが鳴ります。エラー系のアラームでは見えない「何も起きていない」を検知できるのは、このアラームだけです。ただし検知は遅めです。CloudWatch は欠損とみなす前に、15分の評価期間より古いデータポイントも参照するため、トラフィックの停止から ALARM まで約20分かかりました。

### 7. ALARM **と** OK を、暗号化したトピックへ通知する

すべてのアラームは `AlarmActions` と `OKActions` の両方にトピックを持つので、アラームを受けた人は復旧も知ることができます。トピックは**カスタマーマネージドキー**で暗号化しています。AWS マネージドキー `alias/aws/sns` で暗号化したトピックには CloudWatch アラームが発行できません。そのキーポリシーは変更できず、`cloudwatch.amazonaws.com` を許可できないためです。CMK のキーポリシーで CloudWatch に `kms:Decrypt` と `kms:GenerateDataKey*` を `aws:SourceAccount` 条件付きで許可しています。また `enforceSSL: true` はトピックポリシーを作り、アカウント内のアラームの発行を許していたデフォルトポリシーがなくなるため、`cloudwatch.amazonaws.com` 向けの `sns:Publish` ステートメント（同じく `aws:SourceAccount` 条件付き）を明示的に追加しています。

### 8. 保存した Logs Insights クエリとダッシュボード

`QueryDefinition` で「最近のエラー」クエリをロググループに対して保存します。Logs Insights を開いた人は、毎回入力し直さずに保存済みクエリから実行できます。ダッシュボードには、よく使うウィジェットを 1 ページにまとめています。

| ウィジェット | 表示内容 |
| --- | --- |
| `TextWidget` | ダッシュボードの目的 |
| `AlarmStatusWidget` | 5 つのアラームの状態 |
| `GraphWidget` | 呼び出し数とエラー数（左軸）、エラー率としきい値（右軸）、実行時間と異常検出バンド |
| `SingleValueWidget` | 選択した時間範囲での `OrdersProcessed` と `ErrorLogLines`（`setPeriodToTimeRange`） |
| `LogQueryWidget` | 同じ Logs Insights クエリの結果を表で表示 |

ダッシュボードはコードで定義しているため、コンソールで変更しても次のデプロイで上書きされます。

## ⚙️ パラメータ

`parameters/dev-params.ts`（`cloudWatchBasics`）:

| パラメータ | デフォルト | 説明 |
| --- | --- | --- |
| `metricNamespace` | `Example/CloudWatchBasics` | 2 つのカスタムメトリクスの名前空間 |
| `logRetentionDays` | 14 | CloudWatch Logs が受け付ける値 |
| `sampleErrorPercent` | 10 | 0〜100。わざと失敗させる呼び出しの割合 |
| `alarms.window.periodMinutes` | 5 | 期間 |
| `alarms.window.evaluationPeriods` | 3 | N |
| `alarms.window.datapointsToAlarm` | 2 | M（1 ≤ M ≤ N） |
| `alarms.errorsThreshold` | 5 | 1 期間あたりのエラー数 |
| `alarms.errorRatePercentThreshold` | 20 | % |
| `alarms.durationAnomalyBandWidth` | 2 | 標準偏差の数 |
| `alarms.errorLogLinesThreshold` | 5 | 1 期間あたりの ERROR 行数 |
| `alarms.notificationEmail` | 未設定 | トピックに登録するメールアドレス |

スケジュールでは 5 分間に 5 回呼び出され、5 回中 1 回のエラーで既に 20 % になります。そのためデフォルトの 10 % では `error-rate` が頻繁に鳴り、`errors`（1 期間 5 回）と `error-log-lines` はほぼ OK のままです。これは意図的です。トラフィックが非常に少ないとエラー率はぶれやすく、実システムでは最低呼び出し数と組み合わせるのが一般的です（例: `IF(invocations >= 50, ...)`）。`sampleErrorPercent` を 0 にするとアラームが OK に戻る様子を、100 にするとすべてのエラー系アラームが鳴る様子を確認できます。

## 💰 コスト

ap-northeast-1 での月額の概算です（見積もりです。CloudWatch の料金ページを確認してください。一部は無料利用枠に含まれます）。

| 項目 | 計算 | USD/月 |
| --- | --- | --- |
| 標準アラーム | `errors`、`error-log-lines`、`no-orders`: 3 × $0.10 | 0.30 |
| メトリクス数式アラーム | アラーム内のメトリクスごとに課金: 2 × $0.10 | 0.20 |
| 異常検出アラーム | 3 メトリクス分（メトリクスとバンドの上限・下限）: 3 × $0.10 | 0.30 |
| カスタムメトリクス | `OrdersProcessed`、`ErrorLogLines`: 2 × $0.30 | 0.60 |
| ダッシュボード | アカウントで 3 つ目を超えた分は 1 つ $3.00 | 0〜3.00 |
| KMS キー | 1 キー $1.00 | 1.00 |
| Lambda | 約 43,000 回 × 0.2 秒 × 128 MB | 無料利用枠内 |
| CloudWatch Logs | 取り込み約 $0.76/GB（ここでは数 MB）、Logs Insights はスキャン約 $0.0076/GB | < 0.05 |
| **合計** | | **約 2.50〜5.50** |

実システムで注意すべきコスト: メトリクス名とディメンションの組み合わせごとに別のカスタムメトリクスになるため、EMF のディメンションに `orderId` のような値を入れると注文ごとにメトリクスが増えます。ディメンションはカーディナリティの低い値にし、ID はログ行に入れてください（このパターンの `orderId` のように）。高解像度アラーム（10 秒・30 秒の期間）は 1 つ $0.30 です。

## 📋 前提条件

- Node.js と npm、AWS CLI v2、`<project>-<env>` という名前のプロファイル
- 対象リージョンで CDK のブートストラップ済みであること

## 🚀 デプロイ

```bash
cd infrastructure
npm ci
cd workspaces/cloudwatch-alarms-dashboard-basics
export PROJECT=<project> ENV=dev
npm run synth
npm run stage:deploy:all
```

## 🔍 手動で試す

```bash
export AWS_PROFILE=<project>-dev
FN=<project>-dev-cw-sample

# 1. アラームと状態（最初のデータが揃うまでデプロイ後 15〜20 分待つ）
aws cloudwatch describe-alarms --alarm-name-prefix $FN \
  --query "MetricAlarms[].[AlarmName,StateValue]" --output table

# 2. EMF のカスタムメトリクス
aws cloudwatch list-metrics --namespace Example/CloudWatchBasics

# 3. 保存したクエリを実行（またはコンソールの Logs Insights > 保存したクエリ）
QID=$(aws logs start-query --log-group-name /aws/lambda/$FN \
  --start-time $(( $(date +%s) - 3600 )) --end-time $(date +%s) \
  --query-string 'fields @timestamp, level, message, orderId | filter level = "ERROR" | sort @timestamp desc | limit 50' \
  --query queryId --output text)
sleep 5 && aws logs get-query-results --query-id $QID

# 4. ハートビートアラームを鳴らす: サンプルトラフィックを止めて 約20分待ち、再開する
aws events disable-rule --name <project>-dev-cw-sample-traffic
aws events enable-rule  --name <project>-dev-cw-sample-traffic

# 5. 実データを待たずに通知経路をテストする
aws cloudwatch set-alarm-state --alarm-name $FN-errors --state-value ALARM --state-reason "Manual test"
```

CloudWatch コンソールでダッシュボード `<project>-dev-cw-basics` を開いてください。

## 📊 実測結果

| テスト | 結果 |
| --- | --- |
| サンプルのトラフィック | `sampleErrorPercent: 10` で60回追加で呼び出し、10回失敗 |
| EMF のメトリクスとメトリクスフィルター | `PutMetricData` の権限なしで `OrdersProcessed`（`Service=orders`）と `ErrorLogLines` が出る |
| 保存済みクエリ | ERROR の行が `level`、`message`、`orderId` 付きで返る |
| `errors` に `set-alarm-state` | 暗号化されたトピックへ発行 |
| デプロイ直後の心拍アラーム | 作成から1分以内に ALARM、約6分後に OK |
| トラフィックのルールを無効にした後の心拍アラーム | トラフィックの停止から20分後に ALARM になり、トピックへ発行 |
| `duration-anomaly` | 28分後も `INSUFFICIENT_DATA` のまま |

- **心拍アラームは、新規デプロイのたびに1回鳴ります。** 最初のデータポイントより先にアラームができ、欠損データを異常とみなすためです。ALARM と OK が1組届きます。
- **未確認**: 異常検出アラーム（モデルの学習に時間が必要）、実際の失敗で `errors` と `error-rate` がしきい値を超える動作、メールの到達。

## 🧪 テスト

```bash
npm test -w workspaces/cloudwatch-alarms-dashboard-basics
```

| テスト | 確認内容 |
| --- | --- |
| `test/unit/cloudwatch-alarms-dashboard-basics.test.ts` | 関数とロググループ、PutMetricData 権限がないこと、スケジュール、各アラームの統計・評価ウィンドウ・しきい値・欠損データの扱い、数式、異常検出バンド、メトリクスフィルター、ALARM/OK アクション、CMK とトピックポリシー、保存クエリ、ダッシュボードのウィジェット種別、synth 時の検証 |
| `test/compliance/cdk-nag.test.ts` | AwsSolutions（抑制にはすべて理由を記載） |
| `test/snapshot/snapshot.test.ts` | テンプレートとリソース数 |

### cdk-nag の抑制

| ルール | リソース | 理由 |
| --- | --- | --- |
| AwsSolutions-IAM5 | 実行ロールのポリシー | ロググループ ARN の末尾が `:*` で、Lambda が作るログストリームを含めるため |

## 🧹 クリーンアップ

```bash
npm run stage:destroy:all
```

ロググループはスタックと一緒に削除されます。KMS キーは削除予定（待機期間 7 日）になります。カスタムメトリクスは削除できませんが、新しいデータが送られなくなれば課金されず、やがて期限切れになります。

## 📚 参考資料

- [Amazon CloudWatch アラームの使用](https://docs.aws.amazon.com/AmazonCloudWatch/latest/monitoring/AlarmThatSendsEmail.html)
- [CloudWatch アラームによる欠落データの処理の設定](https://docs.aws.amazon.com/AmazonCloudWatch/latest/monitoring/alarms-and-missing-data.html)
- [CloudWatch の異常検出の使用](https://docs.aws.amazon.com/AmazonCloudWatch/latest/monitoring/CloudWatch_Anomaly_Detection.html)
- [メトリクス数式の使用](https://docs.aws.amazon.com/AmazonCloudWatch/latest/monitoring/using-metric-math.html)
- [埋め込みメトリクスフォーマットの仕様](https://docs.aws.amazon.com/AmazonCloudWatch/latest/monitoring/CloudWatch_Embedded_Metric_Format_Specification.html)
- [フィルターを使用したログイベントからのメトリクスの作成](https://docs.aws.amazon.com/AmazonCloudWatch/latest/logs/MonitoringLogData.html)
- [CloudWatch Logs Insights でのログデータの分析](https://docs.aws.amazon.com/AmazonCloudWatch/latest/logs/AnalyzingLogData.html)
- [Amazon CloudWatch の料金](https://aws.amazon.com/cloudwatch/pricing/)
- [AWS CDK `aws-cloudwatch` モジュール](https://docs.aws.amazon.com/cdk/api/v2/docs/aws-cdk-lib.aws_cloudwatch-readme.html)
