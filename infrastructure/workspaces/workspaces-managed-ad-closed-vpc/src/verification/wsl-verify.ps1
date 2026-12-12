# Run verify-apt.sh inside Ubuntu-24.04 (WSL2) on the Windows Server verification instance.
#
# Run by the SSM document <prefix>-apt-verify-wsl (as LocalSystem, after wsl-common.ps1). The
# document writes configure-internal-apt.sh and verify-apt.sh to $WslWorkDir and sets
# $RepositoryUrl before this script runs.
$ErrorActionPreference = 'Stop'
$distro = 'Ubuntu-24.04'
$linuxDir = '/mnt/c/ProgramData/apt-verify'

Invoke-AsWslUser -Script @"
& wsl.exe --distribution $distro --user root -- bash $linuxDir/verify-apt.sh '$RepositoryUrl'
"@
