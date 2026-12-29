*他の言語で読む:* [![🇯🇵 日本語](https://img.shields.io/badge/%F0%9F%87%AF%F0%9F%87%B5-日本語-white)](./README.ja.md) [![🇺🇸 English](https://img.shields.io/badge/%F0%9F%87%BA%F0%9F%87%B8-English-white)](./README.md)

# リージョナル NAT ゲートウェイの VPC: プライベートサブネットだけで全 AZ を 1 つのゲートウェイに - AWS CDK リファレンスアーキテクチャ

![Level 200](https://img.shields.io/badge/Level-200-blue)
![AWS CDK](https://img.shields.io/badge/AWS%20CDK-2.276-blue)
![Amazon VPC](https://img.shields.io/badge/Amazon%20VPC-Regional%20NAT%20Gateway-8C4FFF)

ゾーナル NAT ゲートウェイは 1 つの AZ の 1 つのパブリックサブネットに置かれます。そのため高可用な VPC には、AZ ごとにパブリックサブネットと NAT ゲートウェイ、さらに AZ ごとのルートテーブルが必要でした。**リージョナル NAT ゲートウェイ**は VPC 単位で作られます。パブリックサブネットは不要で、ワークロードのある AZ にまたがって動き、すべてのプライベートサブネットが `0.0.0.0/0` を同じゲートウェイ ID に向けます。

aws-cdk-lib v2.272.0 から、L2 の `Vpc` に `natGatewayProvider: ec2.NatProvider.regionalGateway()` を渡すとこれを作れます。このワークスペースは**プライベートサブネットだけ**の VPC とリージョナル NAT ゲートウェイを構築し、Elastic IP の 2 つの渡し方（AWS 管理、または `availabilityZoneAddresses` による AZ ごとの自前の EIP）と、L2 と組み合わせたときの落とし穴を示します。テンプレートを見ても分からない落とし穴として、**リージョナルゲートウェイでは `eip` / `allocationId` を指定しても使われません**。

> **デプロイ検証済み**（2026-12-29、ap-northeast-1、aws-cdk-lib 2.276.0）。結果は[実測結果](#-実測結果)を参照してください。

![アーキテクチャ](./overview.drawio.svg)

## 📑 目次

- [アーキテクチャ概要](#️-アーキテクチャ概要)
- [設計判断とベストプラクティス](#-設計判断とベストプラクティス)
- [Well-Architected との対応](#️-well-architected-との対応)
- [コスト](#-コスト)
- [セキュリティ](#-セキュリティ)
- [前提条件](#-前提条件)
- [デプロイ](#-デプロイ)
- [実測結果](#-実測結果)
- [テスト戦略](#-テスト戦略)
- [カスタマイズ](#️-カスタマイズ)
- [トラブルシューティングと制限](#-トラブルシューティングと制限)
- [クリーンアップ](#-クリーンアップ)
- [参考資料](#-参考資料)

## 🏗️ アーキテクチャ概要

### 主要コンポーネント

| コンポーネント | 構成 | 理由 |
| --- | --- | --- |
| VPC | `10.96.0.0/16`、AZ は `ap-northeast-1a/c/d` を明記、AZ ごとに `/22` の `PRIVATE_WITH_EGRESS` サブネット 1 つ | パブリックサブネットは不要。`availabilityZoneAddresses` を synth 時に検査できるよう AZ 名を明記する |
| インターネットゲートウェイ | `ec2.Vpc` が作成・アタッチ（既定の `createInternetGateway: true`） | パブリックなリージョナル NAT ゲートウェイは VPC のインターネットゲートウェイ経由で外に出る |
| リージョナル NAT ゲートウェイ | `AWS::EC2::NatGateway`（`AvailabilityMode: regional`、`ConnectivityType: public`、`SubnetId` なし） | 全 AZ で 1 つのゲートウェイ ID |
| ルート | プライベートサブネットごとのルートテーブルに `0.0.0.0/0` → 同じ NAT ゲートウェイ | `ec2.Vpc` が作成 |
| Elastic IP | `nat.eipMode`: `auto`（スタックでは作らない）、`perAzEips`（`eipsPerAz` × AZ 数） | [設計判断 3](#3-アドレスの渡し方は-2-通りeip-は使えない) を参照 |
| ドレイン | `maxDrainDuration` 120 秒（dev） | 外したアドレスが既存の接続を待つ時間 |
| フローログ | REJECT を CloudWatch Logs へ、保持 7 日 | 他の VPC ワークスペースと同じ基本構成 |

### スタック

`lib/stacks/vpc-regional-nat-gateway-stack.ts` の `<project>-<env>-vpc-regional-nat` 1 スタックです。出力は `VpcId`、`RegionalNatGatewayId`、`PrivateSubnetIds`、スタックが EIP を持つときは `NatPublicIps` です。

## 🎯 設計判断とベストプラクティス

### 1. プライベートサブネットだけにする。インターネットゲートウェイは残す

```typescript
const vpc = new ec2.Vpc(this, 'Vpc', {
  ipAddresses: ec2.IpAddresses.cidr('10.96.0.0/16'),
  availabilityZones: ['ap-northeast-1a', 'ap-northeast-1c', 'ap-northeast-1d'],
  subnetConfiguration: [
    { name: 'Private', subnetType: ec2.SubnetType.PRIVATE_WITH_EGRESS, cidrMask: 22 },
  ],
  natGatewayProvider: ec2.NatProvider.regionalGateway({ maxDrainDuration: cdk.Duration.seconds(120) }),
});
```

- `PUBLIC` サブネットは定義しません。`ec2.Vpc` はリージョナルのプロバイダーにサブネットを渡さず（`natSubnets: []`）、ゲートウェイは VPC に作られます。
- **`createInternetGateway: false` にしないでください。** `ec2.Vpc` が NAT ゲートウェイを作るのは、インターネットゲートウェイを作る分岐の中だけです。`false` にすると synth は成功しますが、NAT ゲートウェイは作られず、プライベートサブネットにデフォルトルートも入りません。このスタックはプロバイダーがゲートウェイを返さないときにエラーにし、この CDK の挙動をユニットテストで固定しています。
- 後から ALB などのためにパブリックサブネットを足しても、リージョナルゲートウェイはそれを使いません。

### 2. `natGateways` は無視され、0 はエラーになる

リージョナルのプロバイダーを渡すと、`ec2.Vpc` は常にゲートウェイを 1 つ作ります。`natGateways: 3` でも `AWS::EC2::NatGateway` は 1 つです。一方で 1 未満の値や未解決のトークンは synth 時に**エラー**になります（`natGateways must be at least 1 ...`）。設定したゲートウェイを黙って無効にしてしまうためです。環境によって `natGateways: 0` をパラメーターで渡している既存の VPC を切り替えるときに効いてきます。その環境では `natGatewayProvider` を外してください。このスタックは `natGateways` を渡していません。

### 3. アドレスの渡し方は 2 通り。`eip` は使えない

| `nat.eipMode` | プロパティ | AZ のカバー範囲 | 使いどころ |
| --- | --- | --- | --- |
| `auto`（既定） | `regionalGateway()` | ENI が現れた AZ に AWS が自動で広げ、使われなくなれば縮める | 接続先で IP 制限をしない |
| `perAzEips` | `regionalGateway({ availabilityZoneAddresses })` | **書いた AZ だけ**（手動モード） | 接続先がアドレスを許可リストに入れる、または接続数のために AZ あたり複数アドレスが要る |

#### リージョナルゲートウェイに `eip` / `allocationId` を指定しない

`regionalGateway({ eip })` は、送信元アドレスを 1 つに固定する方法に見えます。`AllocationId` が合成され、デプロイは成功し、CDK の警告も出ませんが、EC2 はこのアドレスを使いません。実機では、CloudTrail の `CreateNatGateway` に `AllocationId` が渡っていたにもかかわらず、ゲートウェイは AWS 管理のアドレスを持つ自動モードで作られました。EIP はどこにも関連付けられず、料金だけがかかります。インスタンスの送信元は、スタックの出力にないアドレスでした。ワークロードのない新しい VPC でも、インスタンスのある VPC でも結果は同じです。VPC・EC2 API・CloudFormation のドキュメントに、この組み合わせの説明はありません。

接続先で許可リストを使う場合は `perAzEips` を選び、`NatPublicIps` の**すべて**のアドレス（AZ ごとに 1 つ以上）を登録してください。このワークスペースに EIP 1 つのモードがないのはこのためです。

`eip` と `allocationId` は同時に指定できません（synth エラー）。`availabilityZoneAddresses` を指定すると、どちらも警告つきで無視されます。

#### モードを変えるとゲートウェイが置き換わる

`perAzEips` から自動モードへの変更（`eip` を指定した構成で測定）では、NAT ゲートウェイが置き換わりました。送信元アドレスが変わり、3 AZ のうち 2 AZ のインスタンスは約 14 秒と約 33 秒、外部に接続できませんでした。既存の接続は維持されません。モードは運用開始前に決めるか、メンテナンス時間に変更してください。

#### 手動モードではプライベートサブネットのある AZ をすべて書く

手動モードのゲートウェイは自分では広がりません。書いていない AZ のプライベートサブネットにもゲートウェイへのデフォルトルートは入りますが、その通信は処理されません。aws-cdk-lib（2.276.0 で確認）は、ゾーン名を比較できるときはこれを synth 時にエラーにします。

```
Subnet is in Availability Zone ap-northeast-1c, which is not listed in `availabilityZoneAddresses` (ap-northeast-1a). ...
```

エントリーが `availabilityZoneId`（`apne1-az4` など）や未解決のトークンを使うとき、また VPC の AZ がトークンのときは検査されません。そこでこのスタックは、VPC に渡すのと同じ `network.availabilityZones` の配列からリストを作り、両者がずれないようにしています。

```typescript
const availabilityZoneAddresses = azs.map((availabilityZone) => ({
  availabilityZone,
  allocationIds: eipsFor(availabilityZone).map((eip) => eip.attrAllocationId),
}));
```

各 AZ は 1 回しか書けず、各エントリーには割り当て ID が 1 つ以上必要です。リージョナル NAT ゲートウェイは AZ あたり最大 32 アドレスを持てます。1 アドレスごとに、同じ宛先（IP・ポート・プロトコル）への同時接続数の上限が 55,000 増えます。`eipsPerAz` は 1〜32 で検証しています。

AZ 名と物理的なゾーンの対応はアカウントごとに違います。複数アカウントで同じ物理ゾーンを使う必要があるなら AZ ID が安定した識別子ですが、その場合は CDK がカバー範囲を検査できません。

### 4. `maxDrainDuration`

ゲートウェイからアドレスを外すとき、既存の接続をこの時間だけ待ってから強制的にアドレスを解放します。サービスの既定は 350 秒です。CDK は 1〜4000 の整数秒を受け付け、それ以外は synth 時にエラーにします。dev は 120 秒で、`maxDrainDurationSeconds` を指定しなければ既定のままです。

### 5. ゲートウェイはインターネットゲートウェイのアタッチを待つ

`ec2.Vpc` はリージョナルゲートウェイをインターネットゲートウェイのリソースに依存させますが、`AWS::EC2::VPCGatewayAttachment` には依存させません。ゾーナルゲートウェイはパブリックサブネットのデフォルトルート経由で間接的にこの順序が付きますが、パブリックサブネットのない VPC では順序を付けるものがありません。このスタックは依存関係を明示的に追加しています（`natGateway.addResourceDependency(attachment)`）。この順序でデプロイに成功しました。依存関係がない場合に失敗するかは試していません。

## 🏛️ Well-Architected との対応

| 柱 | このアーキテクチャでの対応 |
| --- | --- |
| 運用上の優秀性 | 全 AZ で 1 つのゲートウェイ ID・1 つのルート先。EIP の方式・AZ・ドレインを型付きパラメーターで管理。カバー範囲・個数・ドレインを synth 時に検証 |
| セキュリティ | VPC にパブリックサブネットがないため、誤ってパブリック IP つきで配置されることがない。REJECT のフローログ。許可リスト用の EIP は保持できる |
| 信頼性 | 自動モードではゲートウェイが AZ にまたがる（実測では拡張に約 10 分）。手動モードではプライベートサブネットのある AZ をすべて書いたことを synth で確認 |
| パフォーマンス効率 | AZ あたり最大 32 アドレス（`perAzEips`）、アドレスと宛先ごとに同時接続 55,000 |
| コスト最適化 | 課金はゲートウェイが動いている AZ に従う。AZ ごとの使わないパブリックサブネットがない |
| 持続可能性 | AZ ごとの構成ではなく 1 つのマネージドゲートウェイ |

## 💰 コスト

ap-northeast-1（東京）の単価は AWS の価格表（2026-12-01 適用分）、AZ ごとの課金ルールは [Amazon VPC 料金ページ](https://aws.amazon.com/vpc/pricing/)によります。

| 項目 | 単価 | 3 AZ、730 時間 |
| --- | --- | --- |
| リージョナル NAT ゲートウェイ | $0.062 / AZ・時 | $135.78 |
| パブリック IPv4（AZ ごとに 1 つ） | $0.005 / アドレス・時 | $10.95 |
| **固定費の合計** | | **$146.73** |
| データ処理 | $0.062 / GB | 通信量による |

- リージョナル NAT ゲートウェイは、**設定されている AZ ごとに 1 時間単位**で課金されます。データ処理料金はゾーナルゲートウェイと同じで、通常のデータ転送料金が加わります。
- ゲートウェイがある AZ を処理しなくなると（自動の縮小）、その AZ の料金は止まります。

つまり 3 AZ の時間料金はゾーナル NAT ゲートウェイ 3 台と同じで、dev でよく使うゾーナル 1 台と比べると**約 3 倍**です。代わりに得られるのは、パブリックサブネットや AZ ごとのルートテーブルを持たず、1 台のゾーナルゲートウェイへの AZ 間依存もない、AZ 単位の可用性です。`auto` モードで AWS が割り当てるアドレスにも、パブリック IPv4 の料金がかかります。

## 🔒 セキュリティ

- VPC にパブリックサブネットがないので、サブネットの設定でパブリック IP を持つインスタンスはできません。
- ゲートウェイは外向き専用で、入ってくるのは戻りの通信だけです。
- `retainEips: true` にするとスタック削除後も EIP が残るので、スタックを作り直しても許可リストのアドレスを失いません。不要になったら手動で解放してください（割り当て中は課金されます）。
- リージョナル NAT ゲートウェイはプライベート NAT に対応していません。プライベート接続（CIDR が重なるオンプレミスとの接続など）にはゾーナルのプライベート NAT ゲートウェイを使います。

CDK Nag（`AwsSolutionsChecks`）は両方のモードで抑制なしで通ります。

## 📋 前提条件

- Node.js 24、AWS CDK CLI、ブートストラップ済みのアカウント
- aws-cdk-lib **2.272.0 以上**（`NatProvider.regionalGateway()`）。このワークスペースは `^2.276.0` を使用
- `parameters/dev-params.ts` の AZ 名がアカウントとリージョンに存在すること。リージョナル NAT ゲートウェイは制約付き AZ（constrained Availability Zones）では使えません。

## 🚀 デプロイ

```bash
cd infrastructure/workspaces/vpc-regional-nat-gateway

export PROJECT=<project> ENV=dev
npm run synth
npm run stage:deploy:all

# ゲートウェイのカバー範囲とアドレス
aws ec2 describe-nat-gateways --nat-gateway-ids <RegionalNatGatewayId> --profile ${PROJECT}-${ENV}
```

## 🔬 実測結果

AZ ごとに `t4g.nano` を 1 台置き、5 秒ごとに `https://checkip.amazonaws.com` へアクセスして、アドレスが変わった時刻を記録しました（各 1 回の測定）。

| 確認内容 | 結果 |
| --- | --- |
| スタックの作成 | `auto` 196 秒、`perAzEips` 163 秒 |
| `auto`、VPC にワークロードなし | 1 つの AZ（1a）に 1 アドレスだけを持って `available` になる |
| `auto`、3 AZ でインスタンスを起動 | 3 台とも最初から 1a のアドレスで外部に接続できた。起動の約 **10 分**後にゲートウェイが 1c と 1d に広がり、各インスタンスの送信元は自分の AZ のアドレスに変わった。切り替え時のリクエスト失敗はなし |
| `auto`、1d のインスタンスを終了 | 測定を終えた 40 分後も 1d のアドレスが残っていた。縮小は確認できていないため、短時間での料金削減は見込まない |
| `perAzEips` | 最初のリクエストから、各インスタンスが自分の AZ の EIP で外部に接続 |
| `regionalGateway({ eip })` | EIP は関連付けられない。[設計判断 3](#3-アドレスの渡し方は-2-通りeip-は使えない) を参照 |
| ルートテーブル | ゲートウェイ自身のルートテーブル（`0.0.0.0/0` → インターネットゲートウェイ）を AWS が作る。テンプレートには現れない |

モードは `describe-nat-gateways` で確認できます。`AutoProvisionZones` と `AutoScalingIps` は、`auto` では `enabled`、`perAzEips` では `disabled` です。

## 🧪 テスト戦略

```bash
npm test                # 全スイート
npm run test:unit       # 両モードのプロパティと、この README が前提にする aws-cdk-lib の挙動
npm run test:snapshot   # EIP モードごとのスナップショット
npm run test:compliance # EIP モードごとの CDK Nag
```

ユニットテストは上で説明した aws-cdk-lib の挙動も固定しています。`natGateways: 3` でもゲートウェイは 1 つ、`natGateways: 0` はエラー、`createInternetGateway: false` ではゲートウェイが作られない、手動モードで書いていない AZ はエラー、`availabilityZoneId` のエントリーは検査されない、`eip` は警告なしで `AllocationId` になる、`eip` と `allocationId` の同時指定はエラー、の 7 点です。aws-cdk-lib の更新でどれかが変わればテストが失敗するので、README も直してください。

## ⚙️ カスタマイズ

| パラメーター | 既定（dev） | 備考 |
| --- | --- | --- |
| `network.vpcCidr` | `10.96.0.0/16` | |
| `network.availabilityZones` | `1a`、`1c`、`1d` | `availabilityZoneAddresses` にも同じリストを使う |
| `network.privateSubnetCidrMask` | `22` | |
| `nat.eipMode` | `auto` | `auto` / `perAzEips` |
| `nat.eipsPerAz` | `1` | `perAzEips` のみ。1〜32 |
| `nat.maxDrainDurationSeconds` | `120` | `undefined` でサービス既定（350） |
| `nat.retainEips` | `false` | 許可リストに入れるアドレスなら `true` |
| `logRetentionDays` | `7` | フローログのロググループ |

共通の `VpcConstruct`（`infrastructure/common/constructs/vpc/vpc.ts`）で同じパターンを使う場合: `common/types/vpc.ts` に `NatType.REGIONAL_GATEWAY` は既にありますが、`_createNatProvider` はまだこれを扱っておらず、プロバイダーを返しません。この変更はこの構成を使う全ワークスペースに影響するため、このワークスペースには含めていません。

## 🔧 トラブルシューティングと制限

| 症状 | 原因 |
| --- | --- |
| `natGateways must be at least 1 when natGatewayProvider is a Regional NAT Gateway` | リージョナルのプロバイダーに `natGateways: 0`。代わりに `natGatewayProvider` を外す |
| `Subnet is in Availability Zone ... not listed in availabilityZoneAddresses` | 手動モードでプライベートサブネットのある AZ を書き漏らしている。AZ を足すか、自動モードにする |
| テンプレートに `AWS::EC2::NatGateway` がない | `createInternetGateway: false`、または isolated サブネットしかない |
| 新しい AZ の通信がしばらく別の AZ から出ていく | 自動モードは新しい AZ に広がるまで**最大 60 分**かかることがあり、その間は既存の AZ で処理される（AZ をまたぐ） |
| 指定した EIP と違うアドレスから出ていく | リージョナルゲートウェイでは `eip` / `allocationId` が使われない。`availabilityZoneAddresses` を使う |
| ゾーナルからリージョナルに移すと既存の接続が切れる | 切り替えると接続はリセットされる。メンテナンス時間に行う。ゾーナルの EIP を使い回すなら先にゾーナルゲートウェイを削除する必要がある |

## 🧹 クリーンアップ

```bash
npm run stage:destroy:all
# retainEips: true の場合、保持した EIP は不要になったら解放する
aws ec2 describe-addresses --filters Name=tag:Name,Values=${PROJECT}-${ENV}-regional-nat-* --profile ${PROJECT}-${ENV}
```

## 📚 参考資料

- [aws-cdk-lib aws-ec2: Using Regional NAT Gateways](https://docs.aws.amazon.com/cdk/api/v2/docs/aws-cdk-lib.aws_ec2-readme.html)
- [Regional NAT gateways - Amazon VPC ユーザーガイド](https://docs.aws.amazon.com/vpc/latest/userguide/nat-gateways-regional.html)
- [Amazon VPC の料金](https://aws.amazon.com/vpc/pricing/)
- 関連ワークスペース: [vpc-basics](../vpc-basics/)（ゾーナル NAT ゲートウェイ）、[vpc-natinstance-v2](../vpc-natinstance-v2/)（NAT インスタンス）
