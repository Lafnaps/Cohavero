# One bounded external tick. An armed plan may stop only its exact old generation.
# An unknown maintenance script is never replayed.
# Task Scheduler repeats this task independently of the finite role retry budget.
#requires -Version 7
param([Parameter(Mandatory)][string]$Config,[string]$Generation,[switch]$OwnedGate)
$ErrorActionPreference='Stop'
if($OwnedGate -and [Console]::In.ReadLine() -cne 'OWNED'){exit 3}
$Config=(Resolve-Path -LiteralPath $Config).Path
. (Join-Path $PSScriptRoot 'Workspace.Files.ps1')
$cfg=Get-Content -LiteralPath $Config -Raw -Encoding utf8 | ConvertFrom-Json
. (Join-Path $PSScriptRoot 'Workspace.Generations.ps1')
if($env:AW_TEST_SCHEDULER_ADAPTER){
  if($cfg.testMode -ne $true){throw 'Synthetic Scheduler adapter requires a private config'}
  . $env:AW_TEST_SCHEDULER_ADAPTER
}
$selection=Get-WorkspaceGeneration $cfg.runtime
if($Generation){Assert-WorkspaceGenerationRole $selection $Generation 'recovery'}elseif($selection){return}
function RoleTaskName($role){if($selection){return $selection.Record.Tasks.$role.Name};return "Agent Workspace $role"}
$sourceScripts=$PSScriptRoot
$controllerManifest=Join-Path $PSScriptRoot 'controller.json'
if(Test-Path -LiteralPath $controllerManifest){$sourceScripts=(Get-Content -LiteralPath $controllerManifest -Raw|ConvertFrom-Json).sourceScripts}
$pythonw=Join-Path (Split-Path $cfg.python -Parent) 'pythonw.exe'
$identity=[Security.Principal.WindowsIdentity]::GetCurrent()
$owners=@($identity.Name,$identity.User.Value,$env:USERNAME,"$env:COMPUTERNAME\$env:USERNAME")
function RoleTaskMatches($role,$task){
  if($selection){try{Assert-WorkspaceGenerationRole $selection $Generation $role;return $true}catch{return $false}}
  $expected='"{0}" --config "{1}" --role {2}' -f (Join-Path $sourceScripts 'guardian.py'),$Config,$role
  return $task -and $task.Principal.UserId -in $owners -and @($task.Actions).Count -eq 1 -and $task.Actions[0].Execute -ieq $pythonw -and $task.Actions[0].Arguments -ceq $expected
}
$lease=$null
try{$lease=[IO.File]::Open((Join-Path $cfg.runtime 'service-recovery.lock'),[IO.FileMode]::OpenOrCreate,[IO.FileAccess]::ReadWrite,[IO.FileShare]::None)}
catch [IO.IOException]{return}
$observations=[Collections.Generic.List[object]]::new()
try {
  $recovery=$null
  if(Test-Path -LiteralPath (Join-Path $cfg.runtime 'maintenance-recovery.json')){
    try {
      if(Test-Path -LiteralPath $controllerManifest){
        $manifest=Get-Content -LiteralPath $controllerManifest -Raw|ConvertFrom-Json
        foreach($field in $manifest.files.PSObject.Properties){
          if((Get-FileHash -LiteralPath (Join-Path $PSScriptRoot $field.Name) -Algorithm SHA256).Hash.ToLowerInvariant() -cne $field.Value){throw 'Recovery capsule changed'}
        }
      }
      $eligible=@()
      foreach($role in @('manager','web')){
        $candidate=Get-ScheduledTask -TaskName (RoleTaskName $role) -TaskPath '\' -ErrorAction SilentlyContinue
        if($candidate -and $candidate.State -in @('Ready','Running') -and (RoleTaskMatches $role $candidate)){$eligible+=$role}
      }
      $reply=& $cfg.python -B -X utf8 (Join-Path $PSScriptRoot 'maintenance_recovery.py') reconcile --config $Config --allowed ($eligible -join ',')
      $recovery=($reply -join "`n")|ConvertFrom-Json
      if($LASTEXITCODE -ne 0 -and $recovery.state -ne 'unknown'){throw 'Recovery controller failed'}
      if($recovery -isnot [Management.Automation.PSCustomObject] -or $null -eq $recovery.holdRoles -or $null -eq $recovery.startRoles){throw 'Invalid recovery response'}
    }catch{$recovery=@{state='unknown';error=$_.Exception.Message;holdRoles=@('manager','web');startRoles=@()}}
  }
  foreach($role in @('manager','web')){
    $result=[ordered]@{role=$role;action='none';reason='unknown'}
    try {
      $task=Get-ScheduledTask -TaskName (RoleTaskName $role) -TaskPath '\' -ErrorAction SilentlyContinue
      if(-not $task){$result.reason='task_missing';continue}
      if($task.State -eq 'Disabled'){$result.reason='disabled_by_owner';continue}
      if(-not(RoleTaskMatches $role $task)){
        $result.reason='task_definition_changed';continue
      }
      if($recovery -and $role -in $recovery.holdRoles){
        if($role -notin $recovery.startRoles){$result.reason='maintenance_'+$recovery.state;continue}
        if($task.State -eq 'Running'){$result.reason='recovery_start_pending';continue}
        if($task.State -ne 'Ready'){$result.reason='scheduler_state_unknown';continue}
        if($recovery.claimRequired -eq $true){
          $claimReply=& $cfg.python -B -X utf8 (Join-Path $PSScriptRoot 'maintenance_recovery.py') claim-pause-start --config $Config --role $role
          $claim=($claimReply -join "`n")|ConvertFrom-Json
          if($LASTEXITCODE -ne 0 -or $claim.startAllowed -ne $true -or $claim.role -cne $role -or $claim.key -cne $recovery.key){throw 'Maintenance service start not claimed'}
        }
        Start-ScheduledTask -TaskName (RoleTaskName $role) -TaskPath '\'
        $result.action='start_requested';$result.reason='verified_maintenance_rollback';continue
      }
      if($task.State -eq 'Running'){$result.reason='scheduled_task_running';continue}
      if($task.State -ne 'Ready'){$result.reason='scheduler_state_unknown';continue}
      $file=Join-Path $cfg.runtime "$role-process.json"
      if(Test-Path -LiteralPath $file){
        if((Get-Item -LiteralPath $file).Length -gt 16384){throw 'Process metadata exceeds limit'}
        $meta=Get-Content -LiteralPath $file -Raw -Encoding utf8 | ConvertFrom-Json -NoEnumerate
        if($meta -isnot [Management.Automation.PSCustomObject] -or $meta.role -cne $role -or $meta.state -notin @('starting','healthy','restarting','retrying','stopping','stopped')){throw 'Unknown process metadata'}
        if($meta.state -in @('stopping','stopped')){$result.reason='intentional_stop';continue}
        if(($meta.guardianPid -isnot [long] -and $meta.guardianPid -isnot [int]) -or $meta.guardianPid -le 0){throw 'Missing guardian identity'}
        # Stop can be accepted just before guardian death, without state=stopping.
        $marker=Join-Path $cfg.runtime "$role-stopping.json"
        if(Test-Path -LiteralPath $marker){
          if((Get-Item -LiteralPath $marker).Length -gt 512){throw 'Unknown stop marker'}
          $stop=Get-Content -LiteralPath $marker -Raw -Encoding utf8|ConvertFrom-Json -NoEnumerate
          if($stop -isnot [Management.Automation.PSCustomObject] -or ($stop.pid -isnot [long] -and $stop.pid -isnot [int]) -or $stop.token -isnot [string]){throw 'Unknown stop marker'}
          if($meta.generation -and $stop.token -ceq $meta.generation -and $stop.pid -eq $meta.pid){$result.reason='intentional_stop';continue}
        }
        $running=$null
        try{$running=[Diagnostics.Process]::GetProcessById([int]$meta.guardianPid)}catch [ArgumentException]{}
        if($running){
          try {
            # Missing creation time is an older/unknown owner; preserve it.
            if(-not $meta.guardianCreated -or $running.StartTime.ToUniversalTime().ToFileTimeUtc().ToString() -ceq $meta.guardianCreated){
              $result.reason='guardian_alive';continue
            }
          } finally {$running.Dispose()}
        }
      }
      Start-ScheduledTask -TaskName (RoleTaskName $role) -TaskPath '\'
      $result.action='start_requested';$result.reason='guardian_absent'
    } catch {$result.reason='unknown';$result.error=$_.Exception.Message}
    finally {$observations.Add($result)}
  }
  Write-WorkspaceJson -Path (Join-Path $cfg.runtime 'service-recovery-status.json') -Value @{at=[DateTimeOffset]::UtcNow.ToString('o');services=@($observations);recovery=$recovery}
} finally {$lease.Dispose()}
