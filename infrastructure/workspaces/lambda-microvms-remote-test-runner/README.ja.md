# Lambda MicroVMs のリモートテストランナー - AWS CDK リファレンスアーキテクチャ

[![🇯🇵 日本語](https://img.shields.io/badge/%F0%9F%87%AF%F0%9F%87%B5-日本語-white)](./README.ja.md)
[![🇺🇸 English](https://img.shields.io/badge/%F0%9F%87%BA%F0%9F%87%B8-English-white)](./README.md)

![Level 300](https://img.shields.io/badge/Level-300-orange?style=flat-square)

このリポジトリの任意のワークスペースの Jest テストを、手元ではなく **Lambda MicroVM** で実行し、出力と終了コードを手元で実行したときと同じように受け取ります。

MicroVM のイメージにはリポジトリの `node_modules` が入っています (イメージのビルド時に `npm ci` し、スナップショットに残す)。そのため 1 回の実行で送るのは **ソースだけ** です (tar.gz で 200〜300 KiB 程度)。セッション用の MicroVM を 1 台使い回し、使わない間は自動でサスペンドし、次のリクエストで再開します。

```bash
node infrastructure/workspaces/lambda-microvms-remote-test-runner/scripts/remote-test.mjs run lambda-durable-functions-microvms -- --ci
```

> **ステータス: 試作。2026-11-30 に実機デプロイで検証済み** (ap-northeast-1、`aws-cdk-lib` 2.276.0、ベースイメージ `al2023-1`)。[デプロイ検証の結果](#-デプロイ検証の結果) を参照してください。

## 📑 目次

- [目的](#-目的)
- [アーキテクチャ概要](#️-アーキテクチャ概要)
- [設計判断](#-設計判断)
- [コスト](#-コスト)
- [セキュリティ](#-セキュリティ)
- [前提条件](#-前提条件)
- [デプロイ](#-デプロイ)
- [使い方](#使い方)
- [テスト戦略](#-テスト戦略)
- [制約](#-制約)
- [デプロイ検証の結果](#-デプロイ検証の結果)
- [クリーンアップ](#-クリーンアップ)
- [参考資料](#-参考資料)

## 💡 目的

この仕組みを作った開発環境では、リポジトリが Windows のドライブにあり、Linux の開発コンテナには 9p でマウントされていました (`C:\ on /workspaces/... type 9p`)。Jest、ts-jest、esbuild は `node_modules` の小さなファイルを何千と読み、そのたびにこのマウントを通ります。テスト 36 件のワークスペースが、手元では 37 秒、MicroVM では 9.4 秒でした。

リポジトリを Linux のファイルシステム (WSL の ext4 やコンテナのボリューム) に移せば、AWS を使わずに同じボトルネックを解消できます。この構成は、それができない場合や、毎回同じクリーンな Linux 環境で実行したい場合に使います。

## 🏗️ アーキテクチャ概要

![アーキテクチャ図](overview.drawio.svg)

```text
Developer machine (AWS credentials)
  scripts/remote-test.mjs run <workspace> [-- <jest args>]
    1. git ls-files -co --exclude-standard: common/, workspaces/<workspace>/, tsconfig*.json → tar.gz
    2. GetMicrovm (state file) → reuse, or RunMicrovm (autoResumeEnabled, idle 10 min, max 8 h)
    3. CreateMicrovmAuthToken (port 8080, 30 min)
    4. GET  https://<endpoint>/info   lock file hash of the image (warns when it differs)
    5. POST https://<endpoint>/sync?workspace=…   tar.gz → /opt/repo/infrastructure
    6. POST https://<endpoint>/run    {"workspace", "args"} → streamed output, "__REMOTE_EXIT__ <code> <ms>"
    7. exit with the remote exit code

cdk deploy
  S3 asset: Dockerfile + agent + infrastructure/package.json + package-lock.json + workspaces/*/package.json
  AWS::Lambda::MicrovmImage: npm ci → snapshot (agent running, node_modules on disk)
```

### コンポーネント

| リソース | 目的 |
|---|---|
| `AWS::Lambda::MicrovmImage` `TestRunnerImage` | Node.js 22、全ワークスペースの `npm ci`、エージェント (`src/microvm-image/agent/index.mjs`)。ベースライン 4 GiB (2 vCPU、8 vCPU まで一時的に増える) |
| S3 アセット `MicrovmImageAsset` | synth 時にローカルバンドリング (ファイルのコピー) で組み立てる。Docker は不要。ハッシュはマニフェストを含むので、`package-lock.json` が変わると次のデプロイでイメージが作り直される |
| ビルドロール / 実行ロール | ビルドロールはアセットの読み取りとログの書き込み。実行ロールはログの書き込みだけ。テストに AWS へのアクセスは要らない |
| CloudWatch Logs `/lambda-microvms/<prefix>-rtr` | イメージのビルドログ (BuildKit の出力、`npm ci`) とセッションのログ |
| `scripts/remote-test.mjs` | クライアント。開発者の AWS 認証情報を使う。間に API Gateway や Lambda 関数はない |

## 🎯 設計判断

### 1. 依存関係はイメージに、ソースは実行ごとに

重いのは `node_modules` です (4,008 パッケージ。ビルド時の `npm ci` は 21 秒)。イメージに入れるのはマニフェストだけなので、イメージが変わるのは依存関係が変わったときで、コードを変えたときではありません。1 回の実行で送るソースは、共通の `common/`、対象のワークスペース、ルートの `tsconfig` ファイルです。`lambda-durable-functions-microvms` では 116 ファイル、圧縮後 273 KiB でした。`/info` はイメージのロックファイルの SHA-256 を返し、手元のものと違えばクライアントが警告します。

### 2. コントロールプレーンを置かない

開発者は AWS の認証情報をすでに持っています。クライアントが自分で `RunMicrovm` と `CreateMicrovmAuthToken` を呼び、トークンを付けて MicroVM のエンドポイントと通信するので、スタックには API も関数もテーブルもありません。セッションの ID は `scripts/.remote-test-state.json` (git の管理外) に保存します。

### 3. セッションは 1 台で、使わない間はサスペンドする

`autoResumeEnabled: true`、`maxIdleDurationSeconds: 600` です。10 分使わなければ MicroVM が自分でサスペンドし、次のリクエストで再開します。サスペンド後の実行は 10.1 秒で、動作中のセッションの 9.4 秒とほぼ同じでした。Jest の変換キャッシュ (`/tmp`) もサスペンドをまたいで残るので、2 回目以降の Jest の時間は約 4.5 秒です (初回は 12 秒)。

### 4. ソースは上書きではなく入れ替える

`/sync` は展開の前に、前回の `common/` とワークスペースのソースを消します (`node_modules` は残す)。手元で消したファイルがリモートに残ることはありません。`git ls-files -co --exclude-standard` は、コミットしていないファイルや未追跡のファイルを含み、無視対象 (`cdk.out`、`node_modules`) は含みません。

### 5. テストは一般ユーザーで、メタデータエンドポイントなしで動かす

Jest は uid 1000 で、`PATH`、`HOME`、`CI`、`FORCE_COLOR` だけの環境変数で動きます。MicroVM のメタデータエンドポイントはどのプロセスにも実行ロールの認証情報を返すので ([lambda-durable-functions-microvms](../lambda-durable-functions-microvms/) で確認)、エージェントが uid 1000 の `169.254.0.0/16` への経路を `unreachable` の経路表に向けます (`ip rule ... uidrange 1000-1000`)。これには `additionalOsCapabilities: ['ALL']` が必要です。

### 6. 出力はストリームで返す

`/run` はプロセスの出力を届いた順に HTTP のレスポンスに書き、最後に終了コードと所要時間の行を付けます。MicroVM のプロキシはチャンク形式のレスポンスをそのまま通しました。

## 💰 コスト

米国東部 (バージニア北部) の公表価格です。利用するリージョンで確認してください。

| 項目 | 単価 | 例 |
|---|---|---|
| 実行中の MicroVM | vCPU 秒あたり $0.0000276944 + GiB 秒あたり $0.0000036667 | ベースライン 4 GiB / 2 vCPU で 1 時間 $0.25。10 秒の実行と、そのあとの 10 分のアイドル時間で約 $0.043 |
| ベースラインを超えた分 | 秒単位で課金 | 計測していない |
| サスペンド中のセッション | スナップショットの保存、GB 月あたり $0.08 | 計測していない |
| イメージのビルド | アセットが変わるデプロイのたびに MicroVM のビルド時間 | 1 回約 4 分 |

自動サスペンドまでのアイドル時間もベースラインの料金がかかるので、コストに一番効く設定は `session.maxIdleMinutes` です。使い終わったら `remote-test.mjs stop` を実行してください。

## 🔒 セキュリティ

- クライアントは開発者の AWS 認証情報で認証します。MicroVM のエンドポイントは、`CreateMicrovmAuthToken` が発行した、ポート 8080 に限ったトークン付きのリクエストだけを受け付けます。
- テストは uid 1000 で動き、メタデータエンドポイントに届きません。実行ロールもログの書き込みしかできません。
- 拡張された OS の権限 (`ALL`) が効くのは VM の隔離境界の中だけで、一般ユーザーで動く Jest はこの権限を持ちません。
- イメージのビルドは `INTERNET_EGRESS` で npm レジストリに接続します。セッションの MicroVM も、手元のマシンと同じくインターネットに出られます。
- ソースは手元のマシンの外に出ます。手元から出してはいけないコードには使わないでください。

## 📋 前提条件

- Lambda MicroVMs が使えるアカウントとリージョンで、CDK のブートストラップが済んでいること。`Max allocated ARM_64 MicroVM memory` のクォータが 4 GiB 以上あること (検証アカウントは 8 GiB)。
- `${PROJECT}-${ENV}` プロファイルを設定した AWS CLI v2、Node.js 22 以上 (クライアントが `fetch` を使う)、`git`、`tar`。

## 🚀 デプロイ

```bash
cd infrastructure
export PROJECT=myproject ENV=dev
npm run stage:deploy:all -w workspaces/lambda-microvms-remote-test-runner
```

初回のデプロイは 245 秒で、ほぼすべてがイメージのビルドです。`package-lock.json` を変えたら再デプロイしてください。

## 使い方

```bash
R=infrastructure/workspaces/lambda-microvms-remote-test-runner/scripts/remote-test.mjs
export PROJECT=myproject ENV=dev          # プロファイルは ${PROJECT}-${ENV}。AWS_PROFILE でも指定できる

node $R run lambda-durable-functions-microvms -- --ci                  # ワークスペース全体
node $R run lambda-durable-functions-microvms -- --ci test/unit        # -- のあとは Jest の引数
node $R status                                                           # セッションの MicroVM と状態
node $R stop                                                             # セッションを終了
```

Jest の終了コードで終わるので、スクリプトの中で `npx jest` の代わりに使えます。

## 🧪 テスト戦略

| 種類 | ファイル | 内容 |
|---|---|---|
| スタック | `test/unit/lambda-microvms-remote-test-runner-stack.test.ts` | イメージの外向き通信、フック、メモリ、OS の権限、ログだけの実行ロール、出力、8 時間の上限、`listManifests()` |
| スナップショット | `test/snapshot/` | テンプレート全体 (イメージのアセットのキーは依存関係の変更のたびに変わるので置き換える) とリソース数 |
| コンプライアンス | `test/compliance/cdk-nag.test.ts` | AwsSolutions |

## ⚠️ 制約

- 実行できるのは Jest だけです。lint、`tsc`、`cdk synth` にはエージェントのエンドポイントの追加が要ります。
- Docker (コンテナでのアセットのバンドル) や AWS 認証情報が必要なテストは、MicroVM では動きません。
- 1 セッションで同時に実行できるのは 1 つだけです (実行中は `409`)。
- `package-lock.json` の変更には再デプロイ (約 4 分) が要ります。それまではクライアントが警告を出し、古い `node_modules` で実行します。
- 検証したのは arm64 だけです。esbuild のバンドルを含むスナップショットは、手元 (x86_64) のものと一致しました。

## ✅ デプロイ検証の結果

2026-11-30 に ap-northeast-1 で検証しました。手元のマシンは論理 CPU 16、メモリ 14 GiB で、リポジトリは Windows ドライブの 9p マウント上にあります。

| 確認内容 | 結果 |
|---|---|
| デプロイ | 1 回目で 245 秒で `CREATE_COMPLETE`。イメージ内の `npm ci` は 4,008 パッケージで 21 秒 |
| `lambda-durable-functions-microvms` (36 件、esbuild のバンドル、スナップショット、cdk-nag) | 手元: 37.2 秒 / 36.9 秒。リモート、新規セッション: 26.0 秒。リモート、動作中のセッション: 9.4 秒。リモート、`suspend-microvm` のあと: 10.1 秒。36 件すべて成功し、スナップショットも一致 |
| `apigw-lambdalith` (13 件、ワークスペース専用の `node_modules` あり) | 手元: 41.8 秒。リモート、動作中のセッション: 9.6 秒 |
| 動作中のセッションでの内訳 (9.4 秒) | スタックの出力取得と tar 化 1.5 秒 (tar 化だけなら 0.7 秒)、セッションの確認 1.2 秒、トークンと `/info` 0.1 秒、`/sync` 0.2 秒 (MicroVM 内では 0.03 秒)、Jest のプロセス 5.1 秒、Node.js の起動と終了 約 1 秒 |
| コミットしていないファイル | 未追跡の失敗するテストがリモートで実行され、終了コード 1 が手元のシェルに返った |
| 削除したファイル | 手元で消したあとの実行は `No tests found` (リモートからも消えていた) |
| メタデータエンドポイント | イメージのビルド時にエージェントが遮断を記録し、実行時にも規則が残っていた |

## 🧹 クリーンアップ

```bash
node infrastructure/workspaces/lambda-microvms-remote-test-runner/scripts/remote-test.mjs stop
npm run stage:destroy:all -w workspaces/lambda-microvms-remote-test-runner
```

## 📚 参考資料

- [Lambda MicroVMs](https://aws.amazon.com/lambda/lambda-microvms/) / [MicroVM イメージ (サイズ、OS の権限)](https://docs.aws.amazon.com/lambda/latest/dg/microvms-images.html) / [MicroVM の起動](https://docs.aws.amazon.com/lambda/latest/dg/microvms-launching.html)
- [AWS Lambda の料金](https://aws.amazon.com/lambda/pricing/)
- [lambda-durable-functions-microvms](../lambda-durable-functions-microvms/) — エージェントの形と、メタデータエンドポイントの知見の出どころ

## 📄 ライセンス

[LICENSE](../../LICENSE) を参照してください。

## 🏆 このリファレンスアーキテクチャについて

**対象レベル**: 300 (中級)
