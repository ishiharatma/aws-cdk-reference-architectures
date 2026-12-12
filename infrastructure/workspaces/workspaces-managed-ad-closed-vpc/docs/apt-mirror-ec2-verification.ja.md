*Read this in other languages:* [![🇯🇵 日本語](https://img.shields.io/badge/%F0%9F%87%AF%F0%9F%87%B5-日本語-white)](./apt-mirror-ec2-verification.ja.md) [![🇺🇸 English](https://img.shields.io/badge/%F0%9F%87%BA%F0%9F%87%B8-English-white)](./apt-mirror-ec2-verification.md)

# apt ミラーを EC2 で確かめる（Windows Server の WSL2 と Ubuntu）

apt ミラー（`aptMirror`）が閉じたネットワークで使えるかを、Managed AD や WorkSpaces を作らずに確認するための任意のスタックです。`aptVerification.enabled: true` にすると、`<project>-<env>-ws-apt-verify` スタックを作ります（既定は `false` で、作りません）。

## 構成

```text
検証用 VPC（10.255.254.0/24、閉じた VPC とはつながらない）
├─ public サブネット /28 : NAT インスタンス（t4g.micro、Amazon Linux 2023）
└─ private サブネット /26（0.0.0.0/0 は egressEnabled: true のときだけ NAT へ）
    ├─ Windows Server 2025（m8i.large、入れ子の仮想化を有効）＋ WSL2 の Ubuntu 24.04
    ├─ Ubuntu 24.04（t3.micro、amd64）
    ├─ S3 ゲートウェイエンドポイント → apt ミラーのバケット
    └─ SSM のインターフェースエンドポイント（ssm / ssmmessages / ec2messages）
```

| パラメータ | 既定値 | 内容 |
| --- | --- | --- |
| `enabled` | `false` | スタックを作るか。`aptMirror.enabled` も `true` にする |
| `vpcCidr` | `10.255.254.0/24` | 検証用 VPC |
| `egressEnabled` | `true` | private サブネットから NAT インスタンスへのデフォルトルート |
| `natInstanceType` | `t4g.micro` | NAT インスタンス。`t4g.nano` はエラーにする（後述） |
| `windowsInstanceType` | `m8i.large` | 入れ子の仮想化に対応するファミリー以外はエラーにする |
| `linuxInstanceType` | `t3.micro` | ミラーが amd64 だけなので x86 にする |
| `windowsVolumeSizeGiB` | `60` | Windows のルートボリューム |

### 設計のポイント

- **閉じた状態の作り方**：WSL の本体と Ubuntu のディストリビューションは、インターネットから取得します。そのため最初は NAT インスタンス経由で入れ、`egressEnabled: false` で再デプロイしてデフォルトルートを外します。外したあとの private サブネットのルートは、ローカルと S3 ゲートウェイエンドポイントだけで、閉じた VPC と同じになります。
- **バケットポリシー**：ミラーのバケットポリシーの `aws:SourceVpce` に、閉じた VPC と検証用 VPC の 2 つのエンドポイントを並べます。検証用スタックを作らないときは、これまでどおり 1 つです。
- **入れ子の仮想化**：WSL2 は Windows の中で Hyper-V を使います。2026 年 2 月から、ベアメタルではない M8i / C8i / R8i などでも入れ子の仮想化が使えるようになりました。`AWS::EC2::Instance` にはこの設定がないので、起動テンプレートの `CpuOptions.NestedVirtualization: enabled` で指定しています。
- **AMI の固定**：AMI は合成時に 1 回だけ解決し、`cdk.context.json`（git の管理外）に保存します（`cachedInContext`）。デプロイのたびに最新の AMI を解決すると、新しい AMI が出たあとの再デプロイでインスタンスが作り直されます。ルートを外すための再デプロイで Windows が作り直されると、WSL が消えたうえ、入れ直す経路もありません。実際に検証の途中で、Windows と NAT が作り直されました。
- **SSM ドキュメント**：手順は 3 つの Command ドキュメントにまとめています。

| ドキュメント | 実行先 | 内容 |
| --- | --- | --- |
| `<project>-<env>-apt-verify-wsl-setup` | Windows | Windows の機能の有効化と再起動、WSL の MSI のインストール、Ubuntu-24.04 のインストール |
| `<project>-<env>-apt-verify-wsl` | Windows | WSL の中で `verify-apt.sh` を実行する |
| `<project>-<env>-apt-verify-ubuntu` | Ubuntu | `verify-apt.sh` を実行する |

`verify-apt.sh` は、[configure-internal-apt.sh](../src/wsl/configure-internal-apt.sh) で apt の参照先をミラーに切り替えます。そのうえで、次を順に確かめて結果を一覧で出力します。

1. `archive.ubuntu.com` に届かないこと
2. ミラーの `InRelease` が取得できること
3. `apt-get update` と `full-upgrade` が通ること
4. `jq` をミラーから入れられること
5. ミラーにない `nginx` に候補がないこと

## 手順

```bash
export PROJECT=myproject ENV=dev
P="--profile ${PROJECT}-${ENV}"

# 1. parameters/dev-params.ts を編集する
#    aptMirror:       { ...referenceAptMirror, enabled: true }
#    aptVerification: { ...referenceAptVerification, enabled: true }   # egressEnabled: true のまま

# 2. Network、検証用、ミラーの 3 スタックだけをデプロイする（Managed AD と WorkSpaces は作らない）
npx cdk deploy "WorkspacesManagedAdClosedVpc${ENV^}/Network" \
  "WorkspacesManagedAdClosedVpc${ENV^}/AptVerification" \
  "WorkspacesManagedAdClosedVpc${ENV^}/AptMirror" \
  --require-approval never -c project=$PROJECT -c env=$ENV $P

# 3. ミラーを同期する（出力 ManualSyncCommand。2 分ほどで終わり、インスタンスは自分で終了する）
aws ec2 run-instances --launch-template LaunchTemplateId=lt-xxxx,Version='$Latest' --subnet-id subnet-xxxx $P
aws s3 ls s3://<LogBucketName>/sync-logs/ $P      # *-SUCCEEDED.log ができれば完了

# 4. WSL を入れる（NAT 経由。1 回再起動して 10 分ほど）
aws ssm send-command --instance-ids <WindowsInstanceId> \
  --document-name ${PROJECT}-${ENV}-apt-verify-wsl-setup $P

# 5. dev-params.ts を egressEnabled: false にして、検証用スタックだけを再デプロイする
npx cdk deploy "WorkspacesManagedAdClosedVpc${ENV^}/AptVerification" --exclusively \
  --require-approval never -c project=$PROJECT -c env=$ENV $P

# 6. 閉じた状態で確かめる
URL=<RepositoryUrl>
aws ssm send-command --instance-ids <WindowsInstanceId> \
  --document-name ${PROJECT}-${ENV}-apt-verify-wsl --parameters RepositoryUrl=$URL $P
aws ssm send-command --instance-ids <UbuntuInstanceId> \
  --document-name ${PROJECT}-${ENV}-apt-verify-ubuntu --parameters RepositoryUrl=$URL $P
aws ssm get-command-invocation --command-id <CommandId> --instance-id <InstanceId> \
  --query StandardOutputContent --output text $P

# 7. 削除する
npx cdk destroy "WorkspacesManagedAdClosedVpc${ENV^}/AptMirror" \
  "WorkspacesManagedAdClosedVpc${ENV^}/AptVerification" \
  "WorkspacesManagedAdClosedVpc${ENV^}/Network" --force -c project=$PROJECT -c env=$ENV $P
```

`cdk destroy` のあとも、カスタムリソースの Lambda が作るロググループ（`/aws/lambda/<project>-<env>-ws-apt-Custom*` と `/aws/lambda/<project>-<env>-ws-net-Custom*`）は残ります。不要なら削除してください。

## 確認結果（2026-12-12、ap-northeast-1）

ミラーは参照値（`noble`、amd64、`main` と `universe`、priorities は required / important / standard、`packages` に `ubuntu-wsl` など 8 個）のまま同期しました。

| 項目 | 結果 |
| --- | --- |
| 同期 | 約 2 分（Spot の t3.medium）、592 オブジェクト、311.5 MB |
| Scheduler からの起動 | 1 回だけの `at(...)` 式で実行。CloudTrail の `RunInstances` は Scheduler のターゲット用ロール（User-Agent `AmazonEventBridgeScheduler`）から呼ばれ、Spot インスタンスが起動。署名鍵の生成から公開まで約 2 分で `SUCCEEDED`、インスタンスは自分で終了（`User initiated`） |
| NAT インスタンス（t4g.micro） | iptables は active、`MASQUERADE` と `ip_forward=1` が設定済み、メモリは 916 MiB 中 123 MiB を使用 |
| WSL のセットアップ | 機能の有効化 → 再起動 → WSL 3.0.5 → Ubuntu 24.04.5 が `VERSION 2` で起動（`HypervisorPresent: True`） |
| ルートを外したあとの private サブネット | `10.255.254.0/24 local` と S3 のプレフィックスリスト → `vpce-...` だけ |

`egressEnabled: false` にしたあとの `verify-apt.sh` の出力です。

| 項目 | WSL2（Windows Server 2025） | EC2（Ubuntu 24.04） |
| --- | --- | --- |
| カーネル | 6.18.58.1-microsoft-standard-WSL2 | 7.0.0-1021-aws |
| `archive.ubuntu.com` | 届かない | 届かない |
| ミラーの `InRelease` | HTTP 200 | HTTP 200 |
| `apt-get update` | 成功 | 成功 |
| 更新できるパッケージ（前 → 後） | 137 → 1 | 3 → 0 |
| `full-upgrade` | 成功 | 成功 |
| `jq` のインストール | 成功（1.7.1-3ubuntu0.24.04.3、ミラーから） | 成功（同左） |
| `nginx` の候補 | なし | なし |
| ミラーにないインストール済みパッケージ | 70 | 233 |

WSL2 の通信も Windows の NIC から出ていくので、S3 ゲートウェイエンドポイントの `aws:SourceVpce` に一致し、匿名の読み取りが許可されました。

### 結果からわかったこと

- **WSL で 1 件残ったもの**：残ったのは `tmux` でした。ミラーには新しい版（3.4-1ubuntu0.3）がありますが、Ubuntu の段階的な配信（phased updates）で、この端末には `deferred due to phasing` として見送られています。ミラーの不備ではありません。閉じた環境ですぐに当てたい場合は、`APT::Get::Always-Include-Phased-Updates "true";` を apt の設定に加えます。
- **ミラーにないパッケージ**：絞り込みは WSL 向けです。WSL では `snapd`、`unattended-upgrades`、`landscape-client`、`wsl-pro-service` などの 70 個がミラーになく、更新されません。EC2 の Ubuntu では、`openssh-server`、`linux-aws`（カーネル）、`cloud-init`、`snapd`、`chrony`、`grub-*` などの 233 個です。EC2 の Ubuntu をこのミラーで運用する場合は、これらを `packages` に足してください。
- **WSL は LocalSystem では動かない**：SSM の Run Command は LocalSystem で動きますが、WSL は `WSL_E_LOCAL_SYSTEM_NOT_SUPPORTED` で拒否します。そのため、WSL を操作する部分はローカルユーザー `wslverify` のスケジュールタスクで実行しています（[wsl-common.ps1](../src/verification/wsl-common.ps1)）。パスワードは呼び出しのたびに乱数で作り直し、保存しません。このユーザーは Administrators に入れています。保存したパスワードで動くタスクには「バッチジョブとしてログオン」の権利が必要で、Windows Server の既定では Users にこの権利がないからです。権利がないと、タスクは起動されずに `267011` のまま止まります。
- **Windows Server 2025 の wsl.exe**：最初から入っている wsl.exe は起動用のスタブで、LocalSystem から `wsl --install` や `--update` を実行しても「インストールされていない」と返るだけです。WSL の MSI を GitHub の最新リリースから取得し、`msiexec /qn` で入れています。
- **NAT インスタンスのサイズ**：`t4g.nano`（0.5 GiB）だと、Amazon Linux 2023 の起動時の `dnf install iptables-services` がメモリ不足で強制終了されることがあります。そうなると、ヘルスチェックはすべて通るのに、NAT として何も転送しません。`t4g.micro` では問題ありませんでした。

## コスト（ap-northeast-1、検証のあいだだけ）

| 項目 | 単価 | 備考 |
| --- | --- | --- |
| Windows Server m8i.large | $0.2287 / 時間（ライセンス込み） | 検証の費用の半分ほど |
| SSM のインターフェースエンドポイント 3 つ × 1 AZ | $0.014 / 時間 × 3 | |
| NAT インスタンス t4g.micro ＋ パブリック IPv4 | $0.0108 ＋ $0.005 / 時間 | |
| Ubuntu t3.micro | $0.0136 / 時間 | |
| Network スタックのエンドポイント 5 種 × 2 AZ | $0.014 / 時間 × 10 | ミラーのスタックが Network スタックの S3 ゲートウェイエンドポイントを参照するため |

合計は 1 時間あたり約 $0.44 です（2026-12 時点の価格表）。数時間で終えて、すぐに削除してください。
