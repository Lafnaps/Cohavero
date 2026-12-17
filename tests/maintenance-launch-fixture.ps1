param([string]$Script,[string]$WorkDirectory,[string]$Key,[string]$Config,[string]$RecoveryPlan)
$ErrorActionPreference='Stop'
if(-not (Get-Content -LiteralPath $Config -Raw|ConvertFrom-Json).testMode){throw 'Private config required'}
function Get-ScheduledTask {param($TaskName,$ErrorAction)$null}
function New-ScheduledTaskAction {param($Execute,$Argument,$WorkingDirectory)@{Execute=$Execute;Argument=$Argument}}
function New-ScheduledTaskSettingsSet {param($MultipleInstances,$ExecutionTimeLimit,[switch]$AllowStartIfOnBatteries,[switch]$DontStopIfGoingOnBatteries)@{}}
function New-ScheduledTaskPrincipal {param($UserId,$LogonType,$RunLevel)@{}}
function New-ScheduledTask {param($Action,$Settings,$Principal,$Description)@{}}
function Register-ScheduledTask {param($TaskName,$InputObject)}
function Start-ScheduledTask {param($TaskName)}
& (Join-Path $PSScriptRoot '../scripts/Start-WorkspaceMaintenance.ps1') -Script $Script -WorkDirectory $WorkDirectory -Key $Key -Config $Config -RecoveryPlan $RecoveryPlan -TimeoutSeconds 60
