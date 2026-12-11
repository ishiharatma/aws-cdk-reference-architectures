*Read this in other languages:* [![🇯🇵 日本語](https://img.shields.io/badge/%F0%9F%87%AF%F0%9F%87%B5-日本語-white)](./wsl-ubuntu-offline.ja.md) [![🇺🇸 English](https://img.shields.io/badge/%F0%9F%87%BA%F0%9F%87%B8-English-white)](./wsl-ubuntu-offline.md)

# Ubuntu on WSL in WorkSpaces without internet access

The WorkSpaces (Windows Server 2025) of this reference cannot reach the internet, so neither `wsl --install` nor `apt install` works as is. This guide gives two ways to run Ubuntu on WSL2.

| | A. Bring in an image | B. Use the apt mirror |
| --- | --- | --- |
| What you do | Build an Ubuntu with the tools you need on a PC with internet access, export it as a tar and import it in the WorkSpace | Enable the `aptMirror` stack and `apt install` from the internal mirror on S3 |
| Added on AWS | Nothing | The `<project>-<env>-ws-apt-mirror` stack (not created by default) |
| Adding packages | Rebuild and redistribute the image | Add them to the mirror, sync, then each user runs `apt install` |
| Security updates | Rebuild the image (e.g. monthly) | Each user runs `apt full-upgrade` after the weekly sync |
| Fits when | The toolset is fixed and there are few users | Many users, different tools per user, updates needed quickly |

Do the [common preparation](#common-preparation) first for either way.

## Common preparation

### 1. Enable nested virtualization (operator)

WSL2 runs a virtual machine inside the WorkSpace, so enable nested virtualization per WorkSpace. It needs WSP (DCV), a non-GPU bundle and any size except Value. The Windows Server 2025 bundles of this reference qualify. Power or larger is recommended.

```bash
aws workspaces modify-workspace-properties --workspace-id ws-xxxxxxxxx \
  --workspace-properties NestedVirtualizationEnabled=true
# Wait for MODIFYING -> AVAILABLE (the WorkSpace restarts and the user is disconnected)
aws workspaces describe-workspaces --workspace-ids ws-xxxxxxxxx \
  --query 'Workspaces[0].[State,WorkspaceProperties.NestedVirtualizationEnabled]'
```

New WorkSpaces created with `NestedVirtualizationEnabled: true` skip this step. Enabling nested virtualization turns off Credential Guard and VBS.

### 2. Getting files into the WorkSpace

The VPC has no route to the internet, but its S3 gateway endpoint reaches buckets **in the same Region (ap-northeast-1)**. The files to bring in are the WSL MSI, the Ubuntu image (tar) and the setup script.

1. On your PC (with internet access), upload to a bucket and create a presigned URL.

   ```bash
   aws s3 cp wsl.2.x.y.0.x64.msi s3://<bucket>/wsl/
   aws s3 cp ubuntu-24.04-dev.tar s3://<bucket>/wsl/
   aws s3 presign s3://<bucket>/wsl/ubuntu-24.04-dev.tar --expires-in 3600 --region ap-northeast-1
   ```

   A presigned URL created with temporary credentials (SSO etc.) stops working when that session ends. Use it right away.

2. Paste the URL into the WorkSpace (clipboard from the standard PC to WorkSpaces is assumed to be allowed) and download it with PowerShell.

   ```powershell
   $ProgressPreference = 'SilentlyContinue'   # hiding the progress bar speeds up large downloads
   New-Item -ItemType Directory -Force C:\wsl-dist | Out-Null
   Invoke-WebRequest -Uri '<presigned URL>' -OutFile C:\wsl-dist\ubuntu-24.04-dev.tar
   (Get-FileHash C:\wsl-dist\ubuntu-24.04-dev.tar -Algorithm SHA256).Hash   # compare with your PC
   ```

With the `aptMirror` stack (way B), files under `wsl/` in the repository bucket can be downloaded without a presigned URL from `https://<RepositoryBucketName>.s3.ap-northeast-1.amazonaws.com/wsl/<file>`, because anonymous reads from inside the VPC are allowed.

### 3. Install WSL (WorkSpace administrator)

Download `wsl.<version>.x64.msi` from [microsoft/WSL releases](https://github.com/microsoft/WSL/releases) on a PC with internet access and bring it in as above. In an elevated PowerShell on the WorkSpace:

```powershell
dism.exe /online /enable-feature /featurename:VirtualMachinePlatform /all /norestart
dism.exe /online /enable-feature /featurename:Microsoft-Windows-Subsystem-Linux /all /norestart
Restart-Computer
```

After reconnecting, install the MSI.

```powershell
Start-Process msiexec.exe -Wait -ArgumentList '/i C:\wsl-dist\wsl.2.x.y.0.x64.msi /qn /norestart'
wsl --version
wsl --set-default-version 2
```

If users are not local administrators (`userEnabledAsLocalAdministrator: false`), run the same commands from the management instance over WinRM (`Invoke-Command -ComputerName WSAMZN-XXXXXXXX`). Distributions are registered per user, so the user runs the following steps.

`wsl --install` and `wsl --update` download from the internet and do not work. To update WSL, bring in a newer MSI and install it.

## Way A: build and bring in an image

### A-1. Build the image on Windows with internet access

On a Windows PC that can run WSL:

```powershell
wsl --install -d Ubuntu-24.04
```

At first start, create a working user `builder` (removed at the end). Inside Ubuntu, install what you need.

```bash
sudo apt update && sudo apt full-upgrade -y
sudo apt install -y build-essential git curl unzip jq python3-pip python3-venv
# Install non-apt tools (AWS CLI v2, Node.js, ...) now: they cannot be downloaded in the WorkSpace.

# Stop features that wait on the internet
sudo pro config set apt_news=false
sudo sed -i 's/^ENABLED=1/ENABLED=0/' /etc/default/motd-news
sudo systemctl disable apt-daily.timer apt-daily-upgrade.timer

# Keep only the systemd setting in /etc/wsl.conf (the default user is set after import)
printf '[boot]\nsystemd=true\n' | sudo tee /etc/wsl.conf
sudo apt clean
```

Back on Windows, remove `builder` and the history, then export.

```powershell
wsl --terminate Ubuntu-24.04
wsl -d Ubuntu-24.04 -u root -- deluser --remove-home builder
wsl -d Ubuntu-24.04 -u root -- rm -f /root/.bash_history
wsl --terminate Ubuntu-24.04
New-Item -ItemType Directory -Force C:\wsl-dist | Out-Null
wsl --export Ubuntu-24.04 C:\wsl-dist\ubuntu-24.04-dev.tar
(Get-FileHash C:\wsl-dist\ubuntu-24.04-dev.tar -Algorithm SHA256).Hash
```

Do not leave personal data (`~/.ssh`, `~/.aws`, `~/.gitconfig`, ...) in the image. Removing `builder` with its home takes care of it when you follow the steps above.

### A-2. Bring it into the WorkSpace

Put `ubuntu-24.04-dev.tar` in `C:\wsl-dist\` as in [common preparation 2](#2-getting-files-into-the-workspace).

### A-3. Import and create your user (user)

In the user's own WorkSpace, from a normal (non-elevated) PowerShell:

```powershell
$distro = 'Ubuntu-Dev'
$linuxUser = $env:USERNAME.ToLower()

# Under the user profile (D: user volume): survives a rebuild
wsl --import $distro "$env:USERPROFILE\WSL\$distro" C:\wsl-dist\ubuntu-24.04-dev.tar --version 2

wsl -d $distro -u root -- useradd -m -s /bin/bash -G sudo $linuxUser
wsl -d $distro -u root -- passwd $linuxUser      # password for sudo
wsl -d $distro -u root -- sh -c "printf '[boot]\nsystemd=true\n[user]\ndefault=$linuxUser\n' > /etc/wsl.conf"
wsl --terminate $distro
wsl --set-default $distro
```

### A-4. Check

```powershell
wsl -l -v                 # VERSION of Ubuntu-Dev is 2
wsl -d Ubuntu-Dev -- bash -lc 'whoami; . /etc/os-release; echo $PRETTY_NAME; uname -r; git --version'
```

The tar in `C:\wsl-dist\` can be deleted after the import.

### A-5. Update the image

With way A the OS cannot be updated inside the WorkSpace. Rebuild the image from A-1 on a fixed cycle (e.g. monthly) and redistribute it. Users back up their home before swapping:

```powershell
wsl -d Ubuntu-Dev -- bash -lc 'tar czf /mnt/c/wsl-dist/home-backup.tgz -C ~ .'
wsl --unregister Ubuntu-Dev
# Repeat A-3
wsl -d Ubuntu-Dev -- bash -lc 'tar xzf /mnt/c/wsl-dist/home-backup.tgz -C ~'
```

Keeping source code in a repository such as CodeCommit, not only inside WSL, makes the swap easier.

## Way B: use the apt mirror

### B-1. Enable the stack

Set `aptMirror.enabled` to `true` in `parameters/dev-params.ts`. The default is `false`, and then the stack is not created.

```ts
aptMirror: {
  ...referenceAptMirror,
  enabled: true,
  // Add the packages you use (their dependencies are mirrored too)
  packages: [...referenceAptMirror.packages, 'docker.io', 'shellcheck'],
},
```

```bash
PROJECT=myproject ENV=dev npm run stage:deploy:all
```

This creates `<project>-<env>-ws-apt-mirror` with the outputs `RepositoryUrl`, `RepositoryBucketName`, `LogBucketName` and `ManualSyncCommand`.

### B-2. Run the first sync manually

Instead of waiting for the schedule (default: Mondays 03:00 JST), run `ManualSyncCommand` from the outputs.

```bash
aws ec2 run-instances --launch-template LaunchTemplateId=lt-xxxxxxxx,Version='$Latest' \
  --subnet-id subnet-xxxxxxxx
```

The instance shuts itself down and terminates when the sync ends. Check the result:

```bash
aws s3 ls s3://<LogBucketName>/sync-logs/          # <time>-SUCCEEDED.log / -FAILED.log
aws s3 cp s3://<RepositoryBucketName>/ubuntu/last-sync.txt -   # time, key fingerprint, package count
```

The first sync creates the GPG signing key and stores it in Secrets Manager; later syncs reuse it. Note the fingerprint in the log so users can check the key.

### B-3. Install WSL and import Ubuntu

After the [common preparation](#common-preparation), import Ubuntu as in [A-3](#a-3-import-and-create-your-user-user). Either the A-1 image or a plain exported Ubuntu 24.04 works. You can use `wsl/` in the repository bucket to bring it in.

### B-4. Point apt at the internal mirror

The operator uploads the setup script to the bucket:

```bash
aws s3 cp src/wsl/configure-internal-apt.sh s3://<RepositoryBucketName>/ubuntu/configure-internal-apt.sh
```

The user runs it inside Ubuntu on WSL:

```bash
REPO_URL=https://<RepositoryBucketName>.s3.ap-northeast-1.amazonaws.com/ubuntu
curl -fsSLO "$REPO_URL/configure-internal-apt.sh"
sudo bash configure-internal-apt.sh "$REPO_URL"
sudo apt full-upgrade -y
sudo apt install -y build-essential git
```

The script does the following; configure the same by hand if you prefer.

```bash
# 1) Install the signing key (check the fingerprint against the one noted in B-2)
sudo install -d -m 0755 /etc/apt/keyrings
sudo curl -fsSL "$REPO_URL/internal-repo.gpg" -o /etc/apt/keyrings/internal-repo.gpg
gpg --show-keys --with-fingerprint /etc/apt/keyrings/internal-repo.gpg

# 2) Disable the default sources (unreachable from the closed VPC)
sudo mv /etc/apt/sources.list.d/ubuntu.sources /etc/apt/sources.list.d/ubuntu.sources.disabled

# 3) Add the internal mirror (three pockets merged into one suite, component main only)
sudo tee /etc/apt/sources.list.d/internal.sources <<EOF
Types: deb
URIs: $REPO_URL
Suites: noble
Components: main
Signed-By: /etc/apt/keyrings/internal-repo.gpg
EOF

# 4) Do not request translation or Contents indexes the mirror does not have
printf 'Acquire::Languages "none";\nAcquire::IndexTargets::deb::Contents-deb::DefaultEnabled "false";\n' \
  | sudo tee /etc/apt/apt.conf.d/99internal-mirror

# 5) Stop features that try to reach the internet
sudo pro config set apt_news=false
sudo sed -i 's/^ENABLED=1/ENABLED=0/' /etc/default/motd-news

sudo apt update
```

The mirror publishes one suite (`noble`) holding the latest version from `noble`, `noble-updates` and `noble-security`. `Suites` is therefore `noble` only, with no `-updates` or `-security` lines.

### B-5. Adding packages

1. Add the names to `aptMirror.packages` and deploy (the launch template user data changes)
2. Sync with `ManualSyncCommand` (or wait for the next scheduled run)
3. Users run `sudo apt update && sudo apt install <name>`

If `apt install` reports a missing package or unmet dependencies, add that package or the missing dependency to `packages`. The mirror holds only `priorities` (default: required / important / standard), `packages` and their dependencies.

## Troubleshooting

| Symptom | Cause and fix |
| --- | --- |
| `wsl --import` fails with `0x80370102` or a "Virtual Machine Platform" error | Nested virtualization is off or `VirtualMachinePlatform` is missing. Check `NestedVirtualizationEnabled` with `describe-workspaces`. As a last resort, `wsl --set-version Ubuntu-Dev 1` switches to WSL1 (no systemd or Docker) |
| `wsl --install` or `wsl --update` hangs or fails | No internet. Use the MSI and `wsl --import` |
| `Invoke-WebRequest` times out | The bucket is outside ap-northeast-1 (a gateway endpoint reaches only same-Region buckets). Also check `Resolve-DnsName <bucket>.s3.ap-northeast-1.amazonaws.com` in the WorkSpace |
| 403 with a presigned URL | Expired, or the session that created it ended. Create a new one |
| Name resolution fails only inside WSL | `wsl --shutdown` and reopen. If it persists, put `[wsl2]` and `dnsTunneling=true` in `%USERPROFILE%\.wslconfig` |
| `apt update` returns 403 | The request comes from outside the VPC, or `aws:SourceVpce` in the bucket policy does not match. Make sure you run it inside the WorkSpace |
| `apt update` reports `NO_PUBKEY` or a signature error | The signing key is missing or old. Repeat step 1) of B-4. If the signing key was recreated, every user must replace it |
| Sync log is `FAILED` | Read the end of the log. Common causes: a wrong package name (`mirror create` fails), Spot interruption, timeout (`maxRuntimeMinutes`). If Spot capacity is short, set `useSpot: false` |
