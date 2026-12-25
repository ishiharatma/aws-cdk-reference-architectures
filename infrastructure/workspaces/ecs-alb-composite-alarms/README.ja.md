# ECS + ALB 複合アラーム — 1 つの障害に 1 通の通知

*Read this in other languages:* [![🇯🇵 日本語](https://img.shields.io/badge/%F0%9F%87%AF%F0%9F%87%B5-日本語-white)](./README.ja.md) [![🇺🇸 English](https://img.shields.io/badge/%F0%9F%87%BA%F0%9F%87%B8-English-white)](./README.md)

![Level 300](https://img.shields.io/badge/Level-300-orange?style=flat-square)

> **ステータス: 仮実装。** ユニット・スナップショット・cdk-nag のテストが通り、`cdk synth` が成功することまで確かめました。まだデプロイしていません。構成図もこれから作ります。

ECS サービスをメトリクスごとの単独のアラーム（CPU 高、不健全なホスト、5xx の件数など）で監視すると、サービスが止まったときにすべてのアラームが同時に鳴り、復旧した後も数分は鳴り続けます。このパターンでは、メトリクスのアラームは**入力**としてだけ使い、何を通知するかは**複合アラーム**が決めます。1 つの障害で、どんな種類の障害かが分かる通知を 1 通だけ送ります。

## 🏗️ アーキテクチャ概要

```text
ALB（パブリック） ──>  ターゲットグループ  ──>  ECS Fargate サービス（2 AZ に 2 タスク、Container Insights）

入力のアラーム（通知しない）                              複合アラーム（ALARM と OK を通知する）
  健全なターゲットがない（欠損は異常）   ───────────────>  サービス停止 = いずれかの TG で健全なターゲットなし [かつ 稼働予定]
  不健全なターゲットがある              ─┐
  直近に健全なターゲットがなかった       ─┼────────────>  一部劣化     = 不健全あり かつ 直近の停止なし
  AZ x に健全なターゲットがない（AZ ごと）─┼────────────>  AZ の偏り   = AZ x が空 かつ 直近の停止なし [かつ 稼働予定]
  ALB 自身が返した 5xx（FILL）         ─┘────────────>  ELB 5xx    = ELB 5xx かつ 直近の停止なし [かつ 稼働予定]
  稼働予定（必要タスク数 1 以上）        ── 条件（業務時間のスケジュールを設定したときだけ）

直接通知するアラーム:  ターゲット起因の 5xx 率 = IF(リクエスト数 >= 下限, 100 * 5xx / リクエスト数, 0)
EventBridge -> SNS:  ECS のサービスアクション WARN/ERROR（タスクの起動の妨げ、配置の失敗など）、デプロイの失敗
```

### 主なコンポーネント

| コンポーネント | 役割 |
| --- | --- |
| `ServiceHealthAlarmsConstruct` | 1 つ以上のターゲットグループに登録された 1 つの ECS サービスの、入力のアラームと複合アラーム |
| `EcsEventNotificationsConstruct` | ALB のメトリクスには出ない、ECS のサービスアクションとデプロイの失敗のイベント |
| `alarm-text.ts` | `<project>-<env>-<対象>-<事象>` のアラーム名と、条件・一次対応・手順書を含む説明 |
| `SampleEcsServiceConstruct` | 監視する対象: VPC、ALB、ECS Fargate サービス、任意の業務時間のスケジュール |
| SNS トピック（KMS CMK） | すべての通知を受ける。キーポリシーで CloudWatch と EventBridge からの発行を許可する |

## 🎯 設計判断

### 1. 通知するのは複合アラームだけ

入力のアラームにはアクションを付けず、説明にもそう書きます（`Notification: none`）。複合アラームが障害の種類（停止、一部劣化、AZ の冗長性の喪失）を伝えるので、受け取った人はコンソールを開く前にどこから見るかが分かります。

### 2. 「直近の停止」で、後から続くアラームを復旧の後まで止める

抑止の期間に対して `FILL(HealthyHostCount, 0) < 1` を `datapointsToAlarm: 1` で評価すると、期間内に 1 分でも健全なターゲットがなければ ALARM になります。一部劣化・AZ の偏り・ELB 5xx は `NOT 直近の停止` と組み合わせるので、停止の間と、その後の数分（直前の不健全なターゲットや 5xx がまだ集計に残る時間）は通知しません。

### 3. 欠損の意味はメトリクスごとに違う

| メトリクス | 欠損の扱い | 理由 |
| --- | --- | --- |
| `HealthyHostCount`（サービス停止の入力） | 異常 | 登録されたターゲットがないと、メトリクス自体が出ない |
| AZ ごとの `HealthyHostCount` | 異常 | タスクのない AZ は 0 ではなく、データが出ない |
| `HTTPCode_ELB_5XX_Count` | 0 で埋める | 5xx がないとデータ点がなく、アラームが最後の値のまま残る |
| `DesiredTaskCount`（稼働予定の条件） | 正常 | サービスを 0 台にしている間、Container Insights はデータを出さない |

### 4. 5xx は件数ではなく割合で、最小リクエスト数を付ける

`IF(リクエスト数 >= 下限, 100 * 5xx / リクエスト数, 0)` なら、夜間の 2 件中 1 件の失敗では鳴らず、ピーク時の 100 件中 50 件の失敗は見逃しません。

### 5. 業務時間だけ動くサービスは、そのサービス自身の状態で絞る

`service.schedule` を設定すると、業務時間外はサービスを 0 台にし、サービス停止・AZ の偏り・ELB 5xx の通知に「必要タスク数が N 分続けて 1 以上」という条件を加えます。条件はサービス自身から作るので、スケジュールを変えてもアラーム側に cron 式の写しを持たずに済みます。

### 6. ALB から見えないことは ECS のイベントで補う

起動できなかったタスクは、ターゲットグループに登録されません。`ECS Service Action` の WARN/ERROR と `SERVICE_DEPLOYMENT_FAILED` のイベントが理由（イメージの取得、容量、配置）を伝えます。届けられなかったイベントは DLQ に残します。

## 💰 コスト

主な費用（金額は AWS の料金ページで確かめてください。この仮実装には、まだ試算がありません）:

- ALB の時間と LCU、2 タスク分の Fargate の vCPU とメモリ、ALB とタスクのパブリック IPv4 アドレス（サンプルは NAT ゲートウェイを使わない）
- CloudWatch: メトリクスのアラーム（メトリクスの計算式を使うアラームは、式の中のメトリクスごとに課金される）、複合アラーム、Container Insights
- KMS キー、SNS、SQS、CloudWatch Logs（フローログ、コンテナのログ）、ALB のアクセスログ用の S3

## 🚀 デプロイ

```bash
cd infrastructure
npm ci
cd workspaces/ecs-alb-composite-alarms
export PROJECT=<project> ENV=dev
npm run synth
npm run stage:deploy:all
```

通知を受け取るには、`parameters/dev-params.ts` の `notificationEmail` を設定し、届いた確認メールで購読を承認します。

## 🧪 テスト

```bash
npm test -w workspaces/ecs-alb-composite-alarms
```

| テスト | 確かめること |
| --- | --- |
| `test/unit/service-health-alarms.test.ts` | どのアラームが通知するか、複合アラームの条件（抑止と稼働予定の条件）、欠損の扱い、5xx 率の式、パラメータの検証 |
| `test/compliance/cdk-nag.test.ts` | 既定のパラメータと、スケジュールを有効にしたパラメータでの AwsSolutions |
| `test/snapshot/snapshot.test.ts` | テンプレートとリソース数 |

## ⚙️ カスタマイズ

- **ターゲットグループが複数ある**（外部と内部の ALB など）: `targets` に複数を渡します。どれか 1 つで健全なターゲットがなければ「サービス停止」、「直近の停止」はすべてのターゲットグループをまとめて見ます。
- **サービスが複数ある**: サービスごとに `serviceId` を変えて `ServiceHealthAlarmsConstruct` を作ります。
- **しきい値**: `thresholds` の値はすべてサンプルです。ワークロードに合わせて調整してください。

## 🧹 クリーンアップ

```bash
npm run stage:destroy:all
```
