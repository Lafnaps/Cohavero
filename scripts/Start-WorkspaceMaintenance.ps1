#requires -Version 7
[CmdletBinding()]
param(
  [Parameter(Mandatory)][string]$Script,
  [Parameter(Mandatory)][string]$WorkDirectory,
  [Parameter(Mandatory)][ValidatePattern('^[A-Za-z0-9.-]{4,80}$')][string]$Key,
  [ValidateRange(1,5400)][int]$TimeoutSeconds=5400,
  [string]$RecoveryPlan,
  [string]$Config=$(if($env:AW_CONFIG){$env:AW_CONFIG}else{Join-Path ([Environment]::GetFolderPath('UserProfile')) '.cohavero/config.json'})
)
$ErrorActionPreference='Stop'
. (Join-Path $PSScriptRoot 'Workspace.Files.ps1')
. (Join-Path $PSScriptRoot 'Workspace.Recovery.ps1')
$scriptPath=(Resolve-Path -LiteralPath $Script).Path
$workPath=[IO.Path]::GetFullPath($WorkDirectory)
New-Item -ItemType Directory -Path $workPath -Force | Out-Null
$launch=Join-Path $workPath 'maintenance-launch.json'
if(Test-Path -LiteralPath $launch){throw 'Maintenance intent already exists; inspect its receipt instead of starting it again.'}
$cfg=Get-Content -LiteralPath $Config -Raw -Encoding utf8 | ConvertFrom-Json
$python=(Resolve-Path -LiteralPath $cfg.python).Path
if(-not(Test-Path -LiteralPath $python -PathType Leaf)){throw 'Python must be an executable file.'}
$taskName='Agent Workspace maintenance '+$Key
if(Get-ScheduledTask -TaskName $taskName -ErrorAction SilentlyContinue){throw 'Maintenance task already exists.'}
$runner=Join-Path $PSScriptRoot 'Invoke-WorkspaceMaintenance.ps1'
$pwsh=Join-Path $PSHOME 'pwsh.exe'
if(-not(Test-Path -LiteralPath $pwsh)){throw 'Launch maintenance from PowerShell 7.'}
$identity=[Security.Principal.WindowsIdentity]::GetCurrent().Name
# Task Scheduler is outside the manager guardian's kill-on-close Job Object.
# A hidden Start-Process alone still inherits that job and cannot restart it.
# Wrap pwsh in conhost.exe --headless so Windows Terminal console delegation
# never flashes a terminal tab or steals focus when -WindowStyle Hidden runs.
$conhost=Join-Path ([Environment]::GetFolderPath('System')) 'conhost.exe'
$pwshArgs=('-NoProfile -NonInteractive -WindowStyle Hidden -File "{0}" -LaunchFile "{1}"' -f $runner,$launch)
if(Test-Path -LiteralPath $conhost -PathType Leaf){
  $action=New-ScheduledTaskAction -Execute $conhost -Argument ('--headless "{0}" {1}' -f $pwsh,$pwshArgs) -WorkingDirectory $PSScriptRoot
}else{
  $action=New-ScheduledTaskAction -Execute $pwsh -Argument $pwshArgs -WorkingDirectory $PSScriptRoot
}
$settings=New-ScheduledTaskSettingsSet -MultipleInstances IgnoreNew -ExecutionTimeLimit (New-TimeSpan -Hours 2) -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries
$principal=New-ScheduledTaskPrincipal -UserId $identity -LogonType Interactive -RunLevel Limited
$definition=New-ScheduledTask -Action $action -Settings $settings -Principal $principal -Description 'One reviewed maintenance intent; no recurring trigger. Receipt retained in Work.'
$record=[ordered]@{mode='scheduled';key=$Key;taskName=$taskName;script=$scriptPath;scriptSha256=(Get-FileHash -LiteralPath $scriptPath -Algorithm SHA256).Hash.ToLowerInvariant();python=$python;work=$workPath;timeoutSeconds=$TimeoutSeconds;createdAt=[DateTimeOffset]::UtcNow.ToString('o')}
if($RecoveryPlan){
  $planFile=(Resolve-Path -LiteralPath $RecoveryPlan).Path
  $plan=Get-Content -LiteralPath $planFile -Raw -Encoding utf8|ConvertFrom-Json
  if($plan.key -cne $Key -or [IO.Path]::GetFullPath($plan.work) -ine $workPath -or $plan.config -ine (Resolve-Path -LiteralPath $Config).Path){throw 'Recovery plan does not match this launch'}
  $null=Assert-WorkspaceRecoveryController -Plan $plan
  Assert-WorkspaceRecoveryReady -Config $Config -Plan $plan
  $record.recoveryPlan=$planFile;$record.recoveryPlanSha256=(Get-FileHash -LiteralPath $planFile -Algorithm SHA256).Hash.ToLowerInvariant()
}
# A durable launch record exists before Task Scheduler may start the worker.
Write-WorkspaceJson -Path $launch -Value $record -CreateNew
try {
  Register-ScheduledTask -TaskName $taskName -InputObject $definition | Out-Null
  Start-ScheduledTask -TaskName $taskName
} catch {
  # A lost Task Scheduler acknowledgement does not prove that the worker did
  # not start. The launch wrapper must never overwrite the worker's receipt.
  Write-WorkspaceJson -Path (Join-Path $workPath 'maintenance-launch-status.json') -Value ([ordered]@{state='launch_uncertain';error=$_.Exception.Message;at=[DateTimeOffset]::UtcNow.ToString('o')})
  throw
}
$record | ConvertTo-Json
