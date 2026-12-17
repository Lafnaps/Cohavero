# Read-only selected-generation gate plus an explicit manager-only start request.
# No installation, registration, task update/delete or process termination.
#requires -Version 7
param([Parameter(Mandatory)][string]$Plan,[Parameter(Mandatory)][ValidatePattern('^[a-f0-9]{64}$')][string]$PlanSha,
 [Parameter(Mandatory)][ValidateSet('check','start')][string]$Action)
$ErrorActionPreference='Stop'
. (Join-Path $PSScriptRoot 'Workspace.Generations.ps1')
function Read-BootstrapJson([string]$Path) {
  if((Get-Item -LiteralPath $Path).Length -gt 8388608){throw 'Bootstrap metadata exceeds limit'}
  $value=Get-Content -LiteralPath $Path -Raw -Encoding utf8|ConvertFrom-Json
  if($value -isnot [Management.Automation.PSCustomObject]){throw 'Invalid bootstrap metadata'}
  return $value
}
function Bootstrap-Sha([string]$Path){(Get-FileHash -LiteralPath $Path -Algorithm SHA256).Hash.ToLowerInvariant()}
function Inspect-BootstrapSelection {
  if((Bootstrap-Sha $Plan) -cne $PlanSha){throw 'Bootstrap plan changed'}
  $p=Read-BootstrapJson $Plan
  if($p.version -ne 2 -or $p.supervised -ne $true -or $p.mode -cne 'manager-bootstrap'){throw 'A new supervised manager-bootstrap plan is required'}
  $work=[IO.Path]::GetFullPath($p.work)
  if([IO.Path]::GetFullPath($Plan) -ine (Join-Path $work 'application-plan.json') -or [IO.Path]::GetFullPath($PSScriptRoot) -ine (Join-Path $work 'application-controller')){throw 'Bootstrap controller capsule boundary differs'}
  $cfg=Read-BootstrapJson $p.config
  if((Bootstrap-Sha $p.config) -cne $p.configSha){throw 'Owner configuration changed'}
  $wanted=$p.bootstrap.selection
  if(-not $wanted -or $wanted.generation -cnotmatch '^[A-Za-z0-9][A-Za-z0-9.-]{7,63}$' -or $wanted.bindingSha256 -cnotmatch '^[a-f0-9]{64}$' -or $wanted.controller -isnot [string]){throw 'Incomplete bootstrap selection'}
  $bindings=Join-Path ([IO.Path]::GetFullPath($cfg.runtime)) 'task-generations\bindings'
  $files=@(Get-WorkspaceBindingFiles $bindings)
  if($files.Count -lt 1 -or $files.Count -gt $script:WorkspaceGenerationCapacity){throw 'Selected generation chain is unavailable'}
  $latest=$files[-1].FullName
  if($latest -ine [IO.Path]::GetFullPath($wanted.bindingPath) -or (Bootstrap-Sha $latest) -cne $wanted.bindingSha256){throw 'Selected generation binding changed'}
  $selection=Get-WorkspaceGeneration $cfg.runtime
  if(-not $selection -or $selection.Sha256 -cne $wanted.bindingSha256 -or $selection.Record.Generation -cne $wanted.generation -or $selection.Record.Config -ine [IO.Path]::GetFullPath($p.config) -or $selection.Record.RecoveryController -ine [IO.Path]::GetFullPath($wanted.controller)){throw 'Selected manager generation differs'}
  $controller=[IO.Path]::GetFullPath($wanted.controller)
  $controllerRoot=Join-Path ([IO.Path]::GetFullPath($cfg.runtime)) 'recovery-controllers'
  $controllerSha=Split-Path $controller -Leaf
  if((Split-Path $controller -Parent) -ine $controllerRoot -or $controllerSha -cnotmatch '^[a-f0-9]{64}$'){throw 'Recovery controller boundary differs'}
  $manifestFile=Join-Path $controller 'controller.json'
  if((Bootstrap-Sha $manifestFile) -cne $controllerSha){throw 'Recovery controller manifest changed'}
  $manifest=Read-BootstrapJson $manifestFile
  $names=@('Recover-WorkspaceServices.ps1','Workspace.Files.ps1','maintenance_recovery.py','maintenance_recovery_validation.py','recovery_process.py','guarded_publication.py','guardian.py','supervision.py','Workspace.Generations.ps1','Test-WorkspaceGeneration.ps1','scheduled_entry.py')
  if($manifest.version -ne 1 -or @($manifest.files.PSObject.Properties).Count -ne $names.Count -or -not [IO.Path]::IsPathFullyQualified($manifest.sourceScripts)){throw 'Incomplete recovery controller'}
  foreach($name in $names){
    if($manifest.files.$name -cnotmatch '^[a-f0-9]{64}$' -or (Bootstrap-Sha (Join-Path $controller $name)) -cne $manifest.files.$name){throw 'Recovery controller file changed'}
  }
  foreach($role in @('manager','recovery')){Assert-WorkspaceGenerationRole $selection $wanted.generation $role}
  # Re-read the latest binding after Scheduler/manifest reads. A newly selected
  # generation never inherits this bootstrap's permission to start a service.
  $current=@(Get-WorkspaceBindingFiles $bindings)
  if($current.Count -ne $files.Count -or $current[-1].FullName -ine $latest -or (Bootstrap-Sha $latest) -cne $wanted.bindingSha256){throw 'Selection changed during bootstrap validation'}
  if((Bootstrap-Sha $Plan) -cne $PlanSha -or (Bootstrap-Sha $p.config) -cne $p.configSha){throw 'Bootstrap plan or owner config changed during validation'}
  $name=$selection.Record.Tasks.manager.Name
  $task=Get-ScheduledTask -TaskName $name -TaskPath '\' -ErrorAction Stop
  if(-not $task -or $task.State -notin @('Ready','Running')){throw 'Manager task is disabled or unavailable'}
  return @{allowed=$true;generation=$wanted.generation;state=([string]$task.State).ToLowerInvariant();taskName=$name;bindingSha256=$wanted.bindingSha256;controller=$controller;sourceScripts=$manifest.sourceScripts}
}
try {
  # Fixtures may replace Scheduler reads/start only for an explicitly private cfg.
  if($env:AW_TEST_SCHEDULER_ADAPTER){
    if((Bootstrap-Sha $Plan) -cne $PlanSha){throw 'Bootstrap plan changed'}
    $initial=Read-BootstrapJson $Plan;$cfg=Read-BootstrapJson $initial.config
    if($cfg.testMode -ne $true){throw 'Synthetic Scheduler adapter requires a private config'}
    . $env:AW_TEST_SCHEDULER_ADAPTER
  }
  $result=Inspect-BootstrapSelection
  if($Action -eq 'start'){
    $result=Inspect-BootstrapSelection
    if($result.state -ceq 'running'){$result.state='observed_running'}
    elseif($result.state -ceq 'ready'){
      Start-ScheduledTask -TaskName $result.taskName -TaskPath '\'
      $result.state='start_requested'
    }else{throw 'Unexpected manager task state'}
  }
  $result|ConvertTo-Json -Depth 8 -Compress
}catch{@{allowed=$false;state='blocked';error=$_.Exception.Message}|ConvertTo-Json -Compress;exit 3}
