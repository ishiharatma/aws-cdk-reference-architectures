# Helpers shared by the WSL SSM documents.
#
# SSM runs scripts as LocalSystem, and WSL refuses it (WSL_E_LOCAL_SYSTEM_NOT_SUPPORTED).
# Invoke-AsWslUser runs a PowerShell snippet as a dedicated local user through a one-shot
# scheduled task and returns its output. The user's password is random and reset on every call;
# it is never stored. The user is a local administrator (see below); it exists only on this
# verification instance.
$WslUser = 'wslverify'
$WslWorkDir = 'C:\ProgramData\apt-verify'

function New-RandomPassword {
  $chars = [char[]]'ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz23456789!#%+=?@'
  $bytes = New-Object byte[] 32
  [System.Security.Cryptography.RandomNumberGenerator]::Create().GetBytes($bytes)
  'Aa1!' + (-join ($bytes | ForEach-Object { $chars[$_ % $chars.Length] }))
}

function Invoke-AsWslUser {
  param(
    [Parameter(Mandatory)][string]$Script,
    [int]$TimeoutMinutes = 50
  )
  New-Item -ItemType Directory -Force -Path $WslWorkDir | Out-Null
  $password = New-RandomPassword
  $secure = ConvertTo-SecureString $password -AsPlainText -Force
  if (-not (Get-LocalUser -Name $WslUser -ErrorAction SilentlyContinue)) {
    New-LocalUser -Name $WslUser -Password $secure -PasswordNeverExpires `
      -Description 'Runs WSL for the apt mirror verification' | Out-Null
  } else {
    Set-LocalUser -Name $WslUser -Password $secure
  }
  # A scheduled task with a stored password needs "Log on as a batch job", which Windows Server
  # grants to Administrators (not to Users). Without it the task never starts (267011).
  if (-not (Get-LocalGroupMember -Group 'Administrators' -Member $WslUser -ErrorAction SilentlyContinue)) {
    Add-LocalGroupMember -Group 'Administrators' -Member $WslUser
  }

  $id = [guid]::NewGuid().ToString('N').Substring(0, 8)
  $taskScript = Join-Path $WslWorkDir "task-$id.ps1"
  $log = Join-Path $WslWorkDir "task-$id.log"
  $done = Join-Path $WslWorkDir "task-$id.exit"
  @"
`$ErrorActionPreference = 'Continue'
`$env:WSL_UTF8 = '1'
& {
$Script
} *>&1 | Out-File -FilePath '$log' -Encoding utf8
Set-Content -Path '$done' -Value `$LASTEXITCODE
"@ | Set-Content -Path $taskScript -Encoding utf8
  # The task's user must be able to write the log.
  & icacls.exe $WslWorkDir /grant "${WslUser}:(OI)(CI)M" | Out-Null

  $taskName = "apt-verify-$id"
  $action = New-ScheduledTaskAction -Execute 'powershell.exe' `
    -Argument "-NoProfile -ExecutionPolicy Bypass -File `"$taskScript`""
  $settings = New-ScheduledTaskSettingsSet -ExecutionTimeLimit (New-TimeSpan -Minutes $TimeoutMinutes)
  Register-ScheduledTask -TaskName $taskName -Action $action -Settings $settings `
    -User $WslUser -Password $password -RunLevel Limited | Out-Null
  try {
    Start-ScheduledTask -TaskName $taskName
    $deadline = (Get-Date).AddMinutes($TimeoutMinutes)
    while (-not (Test-Path $done) -and (Get-Date) -lt $deadline) { Start-Sleep -Seconds 5 }
    if (Test-Path $log) { Get-Content -Path $log -Encoding utf8 }
    if (-not (Test-Path $done)) { throw "task $taskName timed out" }
    $exit = [int](Get-Content -Path $done)
    if ($exit -ne 0) { throw "task $taskName exited with $exit" }
  } finally {
    Unregister-ScheduledTask -TaskName $taskName -Confirm:$false -ErrorAction SilentlyContinue
    Remove-Item -Path $taskScript, $log, $done -Force -ErrorAction SilentlyContinue
  }
}
