# Lambda から使う EFS 共有ストレージ — アクセスポイント、TLS 必須ポリシー、NAT なし

*他の言語で読む:* [![🇯🇵 日本語](https://img.shields.io/badge/%F0%9F%87%AF%F0%9F%87%B5-日本語-white)](./README.ja.md) [![🇺🇸 English](https://img.shields.io/badge/%F0%9F%87%BA%F0%9F%87%B8-English-white)](./README.md)

![Level 200](https://img.shields.io/badge/Level-200-blue?style=flat-square)

> **デプロイ検証済み**（ap-northeast-1、2026-12-29）。結果は[実測結果](#-実測結果)にまとめました。

Lambda の `/tmp` は実行環境ごとに独立しており、S3 はファイルシステムではなくオブジェクトストレージです。複数の関数（あるいは関数と ECS タスクや EC2 インスタンス）が**同じファイルを通常のファイル API で読み書きしたい**ときのマネージドな選択肢が Amazon EFS です。このパターンでは、安全に使うための最小構成を示します。暗号化したファイルシステム、POSIX ユーザーとルートディレクトリを固定する**アクセスポイント**、TLS なし・未認可のマウントを拒否する**ファイルシステムポリシー**、利用側からの NFS（TCP 2049）だけを許可するセキュリティグループです。

## 🏗️ アーキテクチャ概要

![構成図](./overview.png)

```text
VPC（分離サブネットのみ: NAT ゲートウェイなし、インターネットゲートウェイなし、REJECT のフローログ）
│
├── AZ a ── Lambda ENI ──┐                     ┌── EFS マウントターゲット（AZ a）
│                        │  TCP 2049（TLS）    │
├── AZ c ── Lambda ENI ──┼────────────────────>┼── EFS マウントターゲット（AZ c）
│                        │                     │
│   SG: Lambda           │                     │   SG: EFS
│   egress: 2049 -> SG EFS のみ               │   ingress: 2049 <- SG Lambda のみ
│                                              │
│   Lambda（Python 3.14、arm64）               │   EFS ファイルシステム
│   アクセスポイントを /mnt/shared にマウント   │   暗号化、Elastic スループット
│   IAM: ClientMount（このAP経由のみ）、        │   30 日で Standard -> IA、初回アクセスで戻す
│        ClientWrite                           │   自動バックアップ（AWS Backup）
│                                              │   ポリシー: aws:SecureTransport=false を Deny
│                                              │             匿名クライアントに ClientMount なし
│                                              └── アクセスポイント: /lambda、uid/gid 1001、750
│
└──（任意）ECS タスク / EC2 インスタンス: 同じアクセスポイント、自身の SG から 2049 を許可
```

### 主なコンポーネント

| コンポーネント | 役割 |
| --- | --- |
| `SharedFileSystemConstruct` | EFS ファイルシステム、そのセキュリティグループ（自前のルールなし）、TLS 必須のファイルシステムポリシー、アクセスポイント |
| `FileConsumerFunctionConstruct` | 分離サブネットに置くインライン Python の Lambda。アクセスポイントをマウントし、専用の SG とロググループを持つ |
| `EfsLambdaSharedStorageStack` | 分離サブネットの VPC と REJECT のフローログ。2 つのコンストラクトをつなぎ、ID を出力 |

関数は 3 種類のイベントを受け付けます。

| イベント | 結果 |
| --- | --- |
| `{"action": "write", "name": "notes.txt", "content": "hello"}` | `/mnt/shared/notes.txt` にタイムスタンプ付きの行を追記 |
| `{"action": "read", "name": "notes.txt"}` | 内容（先頭 1 MiB）を返す |
| `{"action": "list"}` | ファイルのサイズ・uid・gid と、プロセスの uid/gid を返す |

## 🎯 設計判断

### 1. EFS / S3 / Lambda `/tmp` の使い分け

| | Lambda `/tmp` | Amazon S3 | Amazon EFS |
| --- | --- | --- | --- |
| 呼び出し間で共有 | 同じ実行環境の中だけ。環境が入れ替わると消える | される | される |
| 関数 / ECS / EC2 の間で共有 | できない | できる（API） | できる（NFS マウント） |
| アクセス方法 | ローカルファイルシステム | オブジェクト API（`GetObject` / `PutObject`）、オブジェクト単位の書き込み | POSIX ファイルシステム: 追記、リネーム、ロック、ディレクトリ |
| サイズ | 関数ごとに 512 MB〜10,240 MB | 実質無制限 | データ量に合わせて自動で増減 |
| VPC が必要か | 不要 | 不要 | 必要（マウントターゲットはサブネットに作られる） |
| 典型的な用途 | 作業領域、キャッシュ | データ受け渡し、静的コンテンツ、データレイク、大きな成果物 | 共有ライブラリやモデル、複数のワーカーが更新するファイル、ファイルシステム前提のアプリの移行 |

一度書いて丸ごと読むデータや、VPC 外の利用者がいる場合は S3 を選びます。コードがファイルシステムを前提にしている場合や、多数のワーカーが同じファイルを更新する場合は EFS を選びます。消えてもよいものは `/tmp` に置きます。

### 2. アクセスポイントが「誰として」「どこを」見るかを固定する

アクセスポイントがないと、各クライアントはファイルシステムのルートを見て、自分自身の uid で動きます。Lambda は自分で選べない uid で動くので、アクセスポイントが必要です。アクセスポイントは次のことをします。

- すべてのリクエストを `uid/gid 1001` として実行させる（`PosixUser`）。Lambda・ECS・EC2 が書いたファイルの所有者がそろいます。
- `/lambda` をクライアントの `/` として見せる（`RootDirectory.Path`）。他のディレクトリは見えません。
- 初回利用時に `/lambda` を所有者 `1001:1001`、モード `750` で作る（`CreationInfo`）。`CreationInfo` がないと、ディレクトリが事前に存在しない限りマウントに失敗します。

アプリケーションやテナントごとに、アクセスポイントとディレクトリを分けるのがおすすめです。

### 3. ファイルシステムポリシーは 2 つ目の鍵

セキュリティグループはマウントターゲットに**到達できる相手**を決めます。ファイルシステムポリシーは、接続した NFS クライアントが**何をしてよいか**を決めます。

- `aws:SecureTransport = false なら * を Deny`: 転送時の暗号化を必須にします。Lambda は常に TLS でマウントします。EC2 では `mount -t efs -o tls` が必要です。
- CDK の `allowAnonymousAccess: false` は「マウントターゲット経由なら * に ClientWrite と ClientRootAccess を Allow」を追加しますが、`ClientMount` は**含みません**。そのため IAM で認証しないクライアントはマウント自体ができません。Lambda のロールには `elasticfilesystem:AccessPointArn = このアクセスポイント` の条件付きでのみ `ClientMount` が付くので、ルートや別のアクセスポイントはマウントできません。

ポリシーを持つファイルシステムでは、IAM 認証しないクライアントは匿名として評価されます。ポリシーがまったくないと、マウントターゲットに到達できる誰もがルート権限でマウントできます。

### 4. NAT ゲートウェイを置かない

関数が通信するのは VPC 内の EFS マウントターゲットだけです。Lambda のログは関数の ENI ではなく Lambda サービス経由で送られるので、CloudWatch Logs 用の VPC エンドポイントも不要です。関数から他の AWS API（S3 や Secrets Manager など）を呼ぶ場合は、NAT ゲートウェイではなくそのサービスの VPC エンドポイントを追加してください。

### 5. デフォルトルールのないセキュリティグループ

2 つのセキュリティグループはどちらも `allowAllOutbound: false` で作ります。`lambda.FileSystem.fromEfsAccessPoint` が `connections.allowTo(fileSystem)` を呼ぶので、Lambda の SG に egress が 1 つ、EFS の SG に ingress が 1 つ、どちらも 2 つのグループ間の TCP 2049 だけが作られます。さらに関数がすべてのマウントターゲットに依存するので、ファイルシステムに到達できる前に CloudFormation が関数を作ることはありません。

### 6. スループットモード

| モード | 課金 | 向いている用途 |
| --- | --- | --- |
| Elastic（ここでの既定） | 読み書きした GB 単位 | Lambda のような突発的・予測しにくい負荷。使い切るクレジットがない |
| Bursting | ストレージ料金に含まれる。ベースラインは保存量に比例し、バーストはクレジット制 | 保存量が多く、それで十分なベースラインが得られる定常的なデータ |
| Provisioned | 月額で固定の MiB/s | Bursting を超える一定のスループットが分かっている場合。ここではパラメータ化していない |

データが数 GB だと Bursting のベースラインはごく低く、Lambda のバーストでクレジットを使い切ることがあります。Elastic ならそれを避けられ、アイドル時の料金もかかりません。

### 7. ライフサイクルとバックアップ

30 日アクセスのないファイルは低頻度アクセス（IA。ストレージはずっと安く、GB 単位のアクセス料金がかかる）に移り、初回アクセスで Standard に戻ります（`AFTER_1_ACCESS`）。よく読むファイルが IA のアクセス料金を払い続けることはありません。自動バックアップを有効にすると、ファイルシステムが AWS Backup のデフォルトプラン（日次）に入ります。`destroyOnRemoval: false` にすると、スタック削除後もファイルシステムが残ります。

### 8. 任意の利用者: ECS と EC2（このスタックではデプロイしない）

ECS Fargate タスク（同じアクセスポイント、IAM 認可、TLS）:

```ts
taskDefinition.addVolume({
  name: 'shared',
  efsVolumeConfiguration: {
    fileSystemId: fileSystem.fileSystemId,
    transitEncryption: 'ENABLED',
    authorizationConfig: { accessPointId: accessPoint.accessPointId, iam: 'ENABLED' },
  },
});
container.addMountPoints({ sourceVolume: 'shared', containerPath: '/mnt/shared', readOnly: false });
fileSystem.connections.allowDefaultPortFrom(service);
taskDefinition.taskRole.addToPrincipalPolicy(new iam.PolicyStatement({
  actions: ['elasticfilesystem:ClientMount', 'elasticfilesystem:ClientWrite'],
  resources: [fileSystem.fileSystemArn],
  conditions: { StringEquals: { 'elasticfilesystem:AccessPointArn': accessPoint.accessPointArn } },
}));
```

EC2 インスタンス（`amazon-efs-utils` をインストールし、同じ 2 つのアクションを持つインスタンスプロファイルを付け、その SG から 2049 を許可）:

```bash
sudo mount -t efs -o tls,iam,accesspoint=<AccessPointId> <FileSystemId>:/ /mnt/shared
```

## ⚙️ パラメータ

`parameters/dev-params.ts` → `sharedStorage`:

| パラメータ | 既定値 | 説明 |
| --- | --- | --- |
| `network.vpcCidr` | `10.30.0.0/16` | VPC の CIDR |
| `network.maxAzs` | `2` | AZ 数。AZ ごとに分離サブネットとマウントターゲットを 1 つずつ作る |
| `fileSystem.transitionToIaDays` | `30` | IA に移るまでの未アクセス日数（1, 7, 14, 30, 60, 90, 180, 270, 365） |
| `fileSystem.transitionBackOnAccess` | `true` | 初回アクセスで Standard に戻す |
| `fileSystem.enableAutomaticBackups` | `true` | AWS Backup のデフォルトプラン |
| `fileSystem.throughputMode` | `elastic` | `elastic` または `bursting` |
| `fileSystem.destroyOnRemoval` | `true` | スタックと一緒にファイルシステムを削除（サンプル用）。実データでは `false` |
| `accessPoint.path` | `/lambda` | アクセスポイントのルートディレクトリ（`/` は不可） |
| `accessPoint.uid` / `gid` | `1001` | すべてのリクエストの POSIX ユーザー |
| `accessPoint.permissions` | `750` | EFS がルートディレクトリを作るときのモード |
| `function.mountPath` | `/mnt/shared` | `/mnt/<名前>` であること（Lambda の要件） |
| `function.memorySize` / `timeoutSeconds` | `256` / `30` | Lambda の設定 |

## 🚀 デプロイと手動での動作確認

```bash
cd infrastructure
npm ci
cd workspaces/efs-lambda-shared-storage
export PROJECT=<project> ENV=dev
npm run synth
npm run stage:deploy:all
```

関数（`<project>-dev-efs-file-consumer`）を呼び出します。

```bash
FN=<project>-dev-efs-file-consumer
aws lambda invoke --function-name $FN --cli-binary-format raw-in-base64-out \
  --payload '{"action":"write","name":"notes.txt","content":"hello from lambda"}' /dev/stdout
aws lambda invoke --function-name $FN --cli-binary-format raw-in-base64-out \
  --payload '{"action":"list"}' /dev/stdout
```

期待する結果: `list` で `notes.txt` の所有者が `uid 1001 / gid 1001` になります。`processUid`/`processGid` には Lambda が実際に動いているユーザーが出ます（確認時は 993/990）。アクセスポイントが置き換えるのは NFS 側の ID で、プロセスの ID ではありません。`write` を何度か（または同じアクセスポイントをマウントする別の関数から）呼ぶと、`read` ですべての行が返ります。

## 📊 実測結果

| テスト | 結果 |
| --- | --- |
| `write` を3回、その後 `read` と `list` | `read` で3行すべてが返る。`notes.txt` の所有者は `1001:1001`、プロセスは `993:990` で動作 |
| 1つのファイルへ10並列で `write` | 互いに上書きせず追記される（先頭8行を確認） |
| `../` を含むファイル名 | ハンドラーが拒否（`name must match …`） |
| 速度 | Init 86 ms。この小さなファイルでは1回 5〜20 ms、最初の `list` は 6 ms |
| ファイルシステム | 暗号化、`elastic`、マウントターゲット2つ、ライフサイクルポリシー2つ、バックアップ `ENABLED` |
| デプロイ | 約5分 |

- スタックの作成は5分でしたが、削除には22分かかりました。Lambda がネットワークインターフェイスを解放するのを CloudFormation が待つためです。
- **未確認**: IAM や TLS なしのマウント、ECS と EC2 からの利用、低頻度アクセスへの移行、バックアップの復元。

## 🧪 テスト

```bash
npm test -w workspaces/efs-lambda-shared-storage
```

| テスト | 確認内容 |
| --- | --- |
| `test/unit/efs-lambda-shared-storage.test.ts` | 分離サブネット、暗号化、スループット、ライフサイクル、バックアップ、TLS の Deny、匿名への `ClientMount` なし、アクセスポイントの POSIX ユーザーと作成情報、2049 の ingress/egress が 1 組だけ、Lambda のマウント設定とマウントターゲットへの依存、アクセスポイントに絞った IAM、パラメータ検証 |
| `test/compliance/cdk-nag.test.ts` | 既定パラメータと、保持・Bursting のファイルシステムでの AwsSolutions |
| `test/snapshot/snapshot.test.ts` | テンプレートとリソース数 |

## 💰 コスト（概算）

ap-northeast-1、サンプル（データ 1 GB、軽い利用）での月額の概算です。料金は変わるので、数字に頼る前に [EFS の料金ページ](https://aws.amazon.com/efs/pricing/)を確認してください。

| 項目 | 前提 | USD/月（概算） |
| --- | --- | --- |
| EFS Standard ストレージ | 1 GB | 約 0.36 |
| EFS Elastic スループット | 読み 1 GB + 書き 1 GB | 0.15 未満 |
| AWS Backup（EFS） | 1 GB のウォームバックアップ | 0.10 未満 |
| Lambda | 数千回の呼び出し | 無料枠内 / 0.10 未満 |
| VPC フローログ（REJECT のみ） | ごくわずかな通信 | 0.10 未満 |
| NAT ゲートウェイ / VPC エンドポイント | なし | 0 |
| **合計** | | **約 1 未満** |

コストは主に保存量（Standard は IA よりずっと高いので、ライフサイクルポリシーを入れている）と、Elastic モードでの転送量で増えます。ファイルシステム、マウントターゲット、アクセスポイントには時間課金はありません。

## 🧹 クリーンアップ

```bash
npm run stage:destroy:all
```

`destroyOnRemoval: true` ならファイルシステムとデータは削除されます。自動バックアップで作られた復旧ポイントは AWS Backup のボールト `aws/efs/automatic-backup-vault` に残るので、そちらで削除してください。

## 📚 参考資料

- [Lambda で Amazon EFS を使用する](https://docs.aws.amazon.com/lambda/latest/dg/configuration-filesystem.html)
- [Amazon EFS アクセスポイントの使用](https://docs.aws.amazon.com/efs/latest/ug/efs-access-points.html)
- [IAM を使用したファイルシステムのデータアクセスの制御](https://docs.aws.amazon.com/efs/latest/ug/iam-access-control-nfs-efs.html)
- [Amazon EFS のスループットモード](https://docs.aws.amazon.com/efs/latest/ug/performance.html)
- [ストレージライフサイクルの管理](https://docs.aws.amazon.com/efs/latest/ug/lifecycle-management-efs.html)
- [Amazon ECS での Amazon EFS ボリューム](https://docs.aws.amazon.com/AmazonECS/latest/developerguide/efs-volumes.html)
