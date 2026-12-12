# Install WSL2 and Ubuntu 24.04 on the Windows Server verification instance.
#
# Run by the SSM document <prefix>-apt-verify-wsl-setup (as LocalSystem, after wsl-common.ps1)
# while the private subnet has its default route to the NAT instance. Safe to re-run:
#   1. enables Microsoft-Windows-Subsystem-Linux and VirtualMachinePlatform, then exits 3010 so
#      that SSM reboots the instance and runs the script again,
#   2. installs the WSL package from the latest GitHub release (the inbox wsl.exe of Windows
#      Server 2025 is a stub, and `wsl --install` from it does nothing as LocalSystem),
#   3. installs the Ubuntu-24.04 distribution as the local user $WslUser (WSL refuses
#      LocalSystem) and starts it as WSL2.
$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'
$distro = 'Ubuntu-24.04'

# 1. Windows features
$features = @('Microsoft-Windows-Subsystem-Linux', 'VirtualMachinePlatform')
$pending = @($features | Where-Object {
    (Get-WindowsOptionalFeature -Online -FeatureName $_).State -ne 'Enabled'
  })
if ($pending.Count -gt 0) {
  Enable-WindowsOptionalFeature -Online -FeatureName $pending -All -NoRestart | Out-Null
  Write-Output "Enabled $($pending -join ', '); rebooting (SSM runs this script again)"
  exit 3010
}
Write-Output 'Windows features: enabled'
Write-Output "HypervisorPresent: $((Get-CimInstance Win32_ComputerSystem).HypervisorPresent)"

# 2. WSL package
$ErrorActionPreference = 'Continue'
$env:WSL_UTF8 = '1'
& wsl.exe --version *> $null
$installed = ($LASTEXITCODE -eq 0)
$ErrorActionPreference = 'Stop'
if (-not $installed) {
  [Net.ServicePointManager]::SecurityProtocol = [Net.SecurityProtocolType]::Tls12
  $release = Invoke-RestMethod -UseBasicParsing 'https://api.github.com/repos/microsoft/WSL/releases/latest'
  $asset = $release.assets | Where-Object { $_.name -match '\.x64\.msi$' } | Select-Object -First 1
  $msi = Join-Path $env:TEMP $asset.name
  Write-Output "Installing WSL $($release.tag_name) ($($asset.name))"
  Invoke-WebRequest -UseBasicParsing -Uri $asset.browser_download_url -OutFile $msi
  $process = Start-Process msiexec.exe -ArgumentList '/i', $msi, '/qn', '/norestart' -Wait -PassThru
  if ($process.ExitCode -notin 0, 3010) { throw "msiexec failed ($($process.ExitCode))" }
}

# 3. Distribution (as $WslUser)
Invoke-AsWslUser -Script @"
& wsl.exe --version
`$names = (& wsl.exe --list --quiet | Out-String) -split "``r?``n" | ForEach-Object { `$_.Trim() }
if (`$names -notcontains '$distro') {
  & wsl.exe --install --distribution $distro --web-download --no-launch
  if (`$LASTEXITCODE -ne 0) { exit `$LASTEXITCODE }
}
& wsl.exe --distribution $distro --user root -- bash -c 'head -1 /etc/os-release; uname -r'
& wsl.exe --list --verbose
"@
