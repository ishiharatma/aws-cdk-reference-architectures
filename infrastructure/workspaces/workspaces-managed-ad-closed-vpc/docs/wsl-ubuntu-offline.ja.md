*Read this in other languages:* [![🇯🇵 日本語](https://img.shields.io/badge/%F0%9F%87%AF%F0%9F%87%B5-日本語-white)](./wsl-ubuntu-offline.ja.md) [![🇺🇸 English](https://img.shields.io/badge/%F0%9F%87%BA%F0%9F%87%B8-English-white)](./wsl-ubuntu-offline.md)

# インターネットのない WorkSpaces で WSL の Ubuntu を使う

この基盤の WorkSpaces（Windows Server 2025）は、インターネットに出られません。そのため `wsl --install` も `apt install` もそのままでは動きません。ここでは、Ubuntu を WSL2 で使えるようにする手順を 2 通り説明します。

| | A. イメージを持ち込む | B. apt ミラーを使う |
| --- | --- | --- |
| やること | インターネットのある PC で必要なものを入れた Ubuntu を作り、tar に書き出して WorkSpace で取り込む | `aptMirror` スタックを有効にし、S3 に置いた社内ミラーから `apt install` する |
| AWS 側の追加 | なし | `<project>-<env>-ws-apt-mirror` スタック（既定では作らない） |
| パッケージの追加 | イメージを作り直して配り直す | ミラーの対象に足して同期し、各自が `apt install` する |
| セキュリティ更新 | イメージの作り直し（月 1 回など） | 毎週の同期のあとに各自が `apt full-upgrade` |
| 向いている場合 | 使うツールが決まっている、利用者が少ない | 利用者が多い、ツールが人によって違う、更新を早く当てたい |

どちらの方法でも、最初に[共通の準備](#共通の準備)を済ませます。

## 共通の準備

### 1. 入れ子の仮想化を有効にする（運用者）

WSL2 は WorkSpace の中で仮想マシンを動かすので、WorkSpace ごとに入れ子の仮想化を有効にします。条件は、WSP（DCV）、GPU なし、Value 以外のバンドルであることです。この基盤の Windows Server 2025 バンドルは条件を満たしています。快適に使うなら Power 以上にします。

```bash
aws workspaces modify-workspace-properties --workspace-id ws-xxxxxxxxx \
  --workspace-properties NestedVirtualizationEnabled=true
# MODIFYING のあと AVAILABLE に戻るのを待つ（再起動が入るので、利用者の接続は切れる）
aws workspaces describe-workspaces --workspace-ids ws-xxxxxxxxx \
  --query 'Workspaces[0].[State,WorkspaceProperties.NestedVirtualizationEnabled]'
```

新しく作る WorkSpace は、作成時に `NestedVirtualizationEnabled: true` を指定しておけば、この手順は要りません。入れ子の仮想化を有効にすると、Credential Guard と VBS は無効になります。

### 2. ファイルを WorkSpace に持ち込む方法

VPC にはインターネットへの経路がありませんが、S3 のゲートウェイエンドポイントがあるので、**同じリージョン（ap-northeast-1）**のバケットからはダウンロードできます。持ち込むファイルは、WSL の MSI、Ubuntu のイメージ（tar）、設定用のスクリプトです。

1. 手元の PC（インターネットあり）でバケットに置き、署名付き URL を作ります。

   ```bash
   aws s3 cp wsl.2.x.y.0.x64.msi s3://<bucket>/wsl/
   aws s3 cp ubuntu-24.04-dev.tar s3://<bucket>/wsl/
   aws s3 presign s3://<bucket>/wsl/ubuntu-24.04-dev.tar --expires-in 3600 --region ap-northeast-1
   ```

   一時的な認証情報（SSO など）で作った署名付き URL は、そのセッションが切れると使えなくなります。作ったらすぐに使ってください。

2. URL を WorkSpace に貼り付け（標準 PC から WorkSpaces へのクリップボードは許可している前提）、PowerShell でダウンロードします。

   ```powershell
   $ProgressPreference = 'SilentlyContinue'   # 進捗表示を消すと大きなファイルが速く落ちる
   New-Item -ItemType Directory -Force C:\wsl-dist | Out-Null
   Invoke-WebRequest -Uri '<署名付き URL>' -OutFile C:\wsl-dist\ubuntu-24.04-dev.tar
   (Get-FileHash C:\wsl-dist\ubuntu-24.04-dev.tar -Algorithm SHA256).Hash   # 手元の値と比べる
   ```

方法 B で `aptMirror` スタックを作った場合は、リポジトリ用のバケットの `wsl/` に置けば、署名付き URL なしで `https://<RepositoryBucketName>.s3.ap-northeast-1.amazonaws.com/wsl/<ファイル名>` から取れます（VPC 内からの匿名の読み取りを許可しているため）。

### 3. WSL を入れる（WorkSpace の管理者）

WSL の MSI は、インターネットのある PC で [microsoft/WSL の Releases](https://github.com/microsoft/WSL/releases) から `wsl.<version>.x64.msi` を取ってきて、上の方法で持ち込みます。WorkSpace の管理者の PowerShell で次を実行します。

```powershell
dism.exe /online /enable-feature /featurename:VirtualMachinePlatform /all /norestart
dism.exe /online /enable-feature /featurename:Microsoft-Windows-Subsystem-Linux /all /norestart
Restart-Computer
```

再接続したら、MSI を入れます。

```powershell
Start-Process msiexec.exe -Wait -ArgumentList '/i C:\wsl-dist\wsl.2.x.y.0.x64.msi /qn /norestart'
wsl --version
wsl --set-default-version 2
```

利用者がローカル管理者でない（`userEnabledAsLocalAdministrator: false`）場合は、管理用インスタンスから WinRM（`Invoke-Command -ComputerName WSAMZN-XXXXXXXX`）で同じコマンドを実行します。ディストリビューションの取り込みは利用者ごとなので、次の手順からは利用者本人が行います。

`wsl --install` と `wsl --update` はインターネットから取得するので使えません。WSL を更新するときは、新しい MSI を持ち込んで入れ直します。

## 方法 A：イメージを作って持ち込む

### A-1. インターネットのある Windows でイメージを作る

WSL が使える Windows PC で作業します。

```powershell
wsl --install -d Ubuntu-24.04
```

最初の起動でユーザー名を聞かれるので、作業用に `builder` を作ります。この `builder` は最後に消します。Ubuntu の中で、必要なものを入れます。

```bash
sudo apt update && sudo apt full-upgrade -y
sudo apt install -y build-essential git curl unzip jq python3-pip python3-venv
# apt 以外のツール（AWS CLI v2、Node.js など）も、ここで入れておく。WorkSpace の中では取得できない。

# インターネットに出ようとして待たされる機能を止める
sudo pro config set apt_news=false
sudo sed -i 's/^ENABLED=1/ENABLED=0/' /etc/default/motd-news
sudo systemctl disable apt-daily.timer apt-daily-upgrade.timer

# /etc/wsl.conf を systemd の設定だけにする（既定ユーザーは取り込んだあとで設定する）
printf '[boot]\nsystemd=true\n' | sudo tee /etc/wsl.conf
sudo apt clean
```

Windows 側に戻り、`builder` と履歴を消してから書き出します。

```powershell
wsl --terminate Ubuntu-24.04
wsl -d Ubuntu-24.04 -u root -- deluser --remove-home builder
wsl -d Ubuntu-24.04 -u root -- rm -f /root/.bash_history
wsl --terminate Ubuntu-24.04
New-Item -ItemType Directory -Force C:\wsl-dist | Out-Null
wsl --export Ubuntu-24.04 C:\wsl-dist\ubuntu-24.04-dev.tar
(Get-FileHash C:\wsl-dist\ubuntu-24.04-dev.tar -Algorithm SHA256).Hash
```

`~/.ssh`、`~/.aws`、`~/.gitconfig` などの個人の情報をイメージに残さないでください。`builder` のホームごと消しているので、上の手順どおりなら残りません。

### A-2. WorkSpace に持ち込む

[共通の準備の 2](#2-ファイルを-workspace-に持ち込む方法) の方法で、`ubuntu-24.04-dev.tar` を `C:\wsl-dist\` に置きます。

### A-3. 取り込んで自分のユーザーを作る（利用者）

利用者が自分の WorkSpace で、普通の（管理者でない）PowerShell から実行します。

```powershell
$distro = 'Ubuntu-Dev'
$linuxUser = $env:USERNAME.ToLower()

# ユーザープロファイル（D: のユーザーボリューム）の下に置く。再構築しても残る
wsl --import $distro "$env:USERPROFILE\WSL\$distro" C:\wsl-dist\ubuntu-24.04-dev.tar --version 2

wsl -d $distro -u root -- useradd -m -s /bin/bash -G sudo $linuxUser
wsl -d $distro -u root -- passwd $linuxUser      # sudo で使うパスワードを決める
wsl -d $distro -u root -- sh -c "printf '[boot]\nsystemd=true\n[user]\ndefault=$linuxUser\n' > /etc/wsl.conf"
wsl --terminate $distro
wsl --set-default $distro
```

### A-4. 確認する

```powershell
wsl -l -v                 # Ubuntu-Dev の VERSION が 2
wsl -d Ubuntu-Dev -- bash -lc 'whoami; . /etc/os-release; echo $PRETTY_NAME; uname -r; git --version'
```

`C:\wsl-dist\` の tar は、取り込んだら消してかまいません。

### A-5. イメージを更新する

方法 A では、WorkSpace の中で OS を更新できません。月 1 回など間隔を決めて、A-1 からイメージを作り直して配ります。利用者は、ホームディレクトリを退避してから入れ替えます。

```powershell
wsl -d Ubuntu-Dev -- bash -lc 'tar czf /mnt/c/wsl-dist/home-backup.tgz -C ~ .'
wsl --unregister Ubuntu-Dev
# A-3 をやり直す
wsl -d Ubuntu-Dev -- bash -lc 'tar xzf /mnt/c/wsl-dist/home-backup.tgz -C ~'
```

ソースコードは CodeCommit などのリポジトリに置き、WSL の中だけに残さないようにしておくと、入れ替えが楽になります。

## 方法 B：apt ミラーを使う

### B-1. スタックを有効にする

`parameters/dev-params.ts` の `aptMirror.enabled` を `true` にします。既定は `false` で、そのままではスタックは作られません。

```ts
aptMirror: {
  ...referenceAptMirror,
  enabled: true,
  // 使うパッケージを足す（依存するパッケージも一緒に取り込まれる）
  packages: [...referenceAptMirror.packages, 'docker.io', 'shellcheck'],
},
```

```bash
PROJECT=myproject ENV=dev npm run stage:deploy:all
```

`<project>-<env>-ws-apt-mirror` スタックができ、出力に `RepositoryUrl`、`RepositoryBucketName`、`LogBucketName`、`ManualSyncCommand` が出ます。

### B-2. 最初の同期を手動で実行する

スケジュール（既定は毎週月曜 3:00 JST）を待たずに、出力の `ManualSyncCommand` を実行します。

```bash
aws ec2 run-instances --launch-template LaunchTemplateId=lt-xxxxxxxx,Version='$Latest' \
  --subnet-id subnet-xxxxxxxx
```

インスタンスは同期が終わると自分で停止し、終了します。結果は次で確認します。

```bash
aws s3 ls s3://<LogBucketName>/sync-logs/          # <時刻>-SUCCEEDED.log / -FAILED.log
aws s3 cp s3://<RepositoryBucketName>/ubuntu/last-sync.txt -   # 同期した時刻、署名鍵の指紋、パッケージ数
```

最初の同期で署名用の GPG 鍵が作られ、Secrets Manager に保存されます。2 回目からは同じ鍵を使います。ログに出る指紋（fingerprint）を控えておくと、利用者が鍵を確かめるときに使えます。

### B-3. WSL を入れて Ubuntu を取り込む

[共通の準備](#共通の準備)のあと、[A-3](#a-3-取り込んで自分のユーザーを作る利用者) と同じ手順で Ubuntu を取り込みます。イメージは A-1 で作ったものでも、何も足していない Ubuntu 24.04 を書き出したものでもかまいません。持ち込みには、リポジトリ用のバケットの `wsl/` が使えます。

### B-4. apt の向き先を社内ミラーにする

運用者が、設定用のスクリプトをバケットに置きます。

```bash
aws s3 cp src/wsl/configure-internal-apt.sh s3://<RepositoryBucketName>/ubuntu/configure-internal-apt.sh
```

利用者が WSL の Ubuntu の中で実行します。

```bash
REPO_URL=https://<RepositoryBucketName>.s3.ap-northeast-1.amazonaws.com/ubuntu
curl -fsSLO "$REPO_URL/configure-internal-apt.sh"
sudo bash configure-internal-apt.sh "$REPO_URL"
sudo apt full-upgrade -y
sudo apt install -y build-essential git
```

スクリプトが行うことは次のとおりです。手で設定する場合も同じ内容にします。

```bash
# 1) 署名鍵を置く（出力された指紋が B-2 で控えたものと同じか確かめる）
sudo install -d -m 0755 /etc/apt/keyrings
sudo curl -fsSL "$REPO_URL/internal-repo.gpg" -o /etc/apt/keyrings/internal-repo.gpg
gpg --show-keys --with-fingerprint /etc/apt/keyrings/internal-repo.gpg

# 2) 既定の取得先を止める（閉じた VPC からは届かない）
sudo mv /etc/apt/sources.list.d/ubuntu.sources /etc/apt/sources.list.d/ubuntu.sources.disabled

# 3) 社内ミラーを追加する（3 つのポケットを 1 つにまとめ、コンポーネントは main だけ）
sudo tee /etc/apt/sources.list.d/internal.sources <<EOF
Types: deb
URIs: $REPO_URL
Suites: noble
Components: main
Signed-By: /etc/apt/keyrings/internal-repo.gpg
EOF

# 4) ミラーにない翻訳や Contents の索引を取りにいかない
printf 'Acquire::Languages "none";\nAcquire::IndexTargets::deb::Contents-deb::DefaultEnabled "false";\n' \
  | sudo tee /etc/apt/apt.conf.d/99internal-mirror

# 5) インターネットに出ようとする機能を止める
sudo pro config set apt_news=false
sudo sed -i 's/^ENABLED=1/ENABLED=0/' /etc/default/motd-news

sudo apt update
```

ミラーには `noble`、`noble-updates`、`noble-security` の 3 つから最新の版をまとめた 1 つのスイート（`noble`）が入っています。そのため `Suites` は `noble` だけで、`-updates` や `-security` の行は要りません。

### B-5. パッケージを足したいとき

1. `aptMirror.packages` に名前を足してデプロイする（起動テンプレートのユーザーデータが変わる）
2. `ManualSyncCommand` で同期する（または次の定期実行を待つ）
3. 利用者が `sudo apt update && sudo apt install <名前>` する

`apt install` で「パッケージが見つからない」「依存関係を満たせない」と出たら、そのパッケージ名か足りない依存先を `packages` に足します。ミラーの対象は `priorities`（既定は required / important / standard）と `packages`、およびそれらの依存先だけです。

## トラブルシューティング

| 症状 | 原因と対処 |
| --- | --- |
| `wsl --import` で `0x80370102` や「仮想マシン プラットフォーム」のエラーが出る | 入れ子の仮想化が無効か、`VirtualMachinePlatform` が入っていない。`describe-workspaces` で `NestedVirtualizationEnabled` を確認する。どうしても使えないときは `wsl --set-version Ubuntu-Dev 1` で WSL1 にできる（systemd と Docker は使えない） |
| `wsl --install` や `wsl --update` が進まない、失敗する | インターネットがないため。MSI と `wsl --import` を使う |
| `Invoke-WebRequest` がタイムアウトする | バケットが ap-northeast-1 以外にある（ゲートウェイエンドポイントは同じリージョンのバケットにしか届かない）。WorkSpace で `Resolve-DnsName <bucket>.s3.ap-northeast-1.amazonaws.com` が引けるかも確認する |
| 署名付き URL で 403 になる | 期限切れ、または作成に使ったセッションが切れた。作り直す |
| WSL の中だけ名前解決できない | `wsl --shutdown` してから開き直す。直らなければ `%USERPROFILE%\.wslconfig` に `[wsl2]` と `dnsTunneling=true` を書く |
| `apt update` が 403 になる | VPC の外から取りにいっている、またはバケットポリシーの `aws:SourceVpce` が違う。WorkSpace の中から実行しているか確認する |
| `apt update` で `NO_PUBKEY` や署名のエラーが出る | 署名鍵が置かれていないか古い。B-4 の 1) をやり直す。署名鍵を作り直した場合は、利用者全員の鍵の入れ替えが必要 |
| 同期ログが `FAILED` | ログの最後を見る。パッケージ名の誤り（`mirror create` で失敗）、Spot の中断、時間切れ（`maxRuntimeMinutes`）が多い。Spot の容量が足りないときは `useSpot: false` にする |
