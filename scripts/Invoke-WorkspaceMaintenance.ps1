#requires -Version 7
param([Parameter(Mandatory)][string]$LaunchFile)
$ErrorActionPreference='Stop'
. (Join-Path $PSScriptRoot 'Workspace.Files.ps1')
. (Join-Path $PSScriptRoot 'Workspace.Processes.ps1')
. (Join-Path $PSScriptRoot 'Workspace.Recovery.ps1')
$launch=Get-Content -LiteralPath $LaunchFile -Raw -Encoding utf8 | ConvertFrom-Json
$receipt=Join-Path $launch.work 'maintenance-result.json'
if(Test-Path -LiteralPath $receipt){throw 'Maintenance already has a result; refusing to run the intent twice.'}
$self=[Diagnostics.Process]::GetCurrentProcess()
$result=[ordered]@{state='starting';key=$launch.key;wrapperPid=$PID;wrapperCreated=$self.StartTime.ToUniversalTime().ToFileTimeUtc().ToString();wrapperExe=$self.MainModule.FileName;taskName=$launch.taskName;startedAt=[DateTimeOffset]::UtcNow.ToString('o')}
if($launch.recoveryPlan){$result.recoveryPlanSha256=$launch.recoveryPlanSha256}
# Only the claim owner can execute or publish this intent's receipt.
Write-WorkspaceJson -Path (Join-Path $launch.work 'maintenance-execution.json') -Value $result -CreateNew
function Save-Receipt { Write-WorkspaceJson -Path $receipt -Value $result }
$process=$null;$job=$null;$ownerLease=$null;$roleDeadline=$null;$clock=$null;$wallAnchor=0.0;$exitCode=1
$secondary=[Collections.Generic.List[object]]::new()
function Add-Secondary([string]$Phase,[Exception]$Failure){
  $secondary.Add(@{phase=$Phase;type=$Failure.GetType().Name;message='Secondary failure; primary cause preserved'})
  $result.state='failed';$result.cleanupUnconfirmed=$true
  if(-not $result.Contains('primaryCause')){
    $result.primaryCause=@{type='CleanupUnconfirmed';message='Owned cleanup could not be confirmed'}
  }
  if($script:exitCode -eq 0){$script:exitCode=1}
}
function Remaining-Milliseconds([int]$ReserveSeconds=0){
  $wall=([DateTimeOffset]::UtcNow-[DateTimeOffset]::UnixEpoch).TotalSeconds
  $elapsed=$clock.Elapsed.TotalSeconds
  if([Math]::Abs(($wall-$wallAnchor)-$elapsed) -gt 2){throw [TimeoutException]::new('Original role clock changed')}
  $left=[Math]::Min($roleDeadline-$wall,$roleDeadline-$wallAnchor-$elapsed)-$ReserveSeconds
  if($left -le 0){throw [TimeoutException]::new('Original role deadline budget exhausted')}
  return [int][Math]::Min([int]::MaxValue,[Math]::Floor($left*1000))
}
function Read-RecoveryEvidence {
  $stateFile=Join-Path $launch.work 'recovery-state.json'
  $stateBytes=[IO.File]::ReadAllBytes($stateFile)
  $state=[Text.Encoding]::UTF8.GetString($stateBytes)|ConvertFrom-Json
  $stateSha=[Convert]::ToHexString([Security.Cryptography.SHA256]::HashData($stateBytes)).ToLowerInvariant()
  if($state.key -cne $launch.key -or $state.deadline -ne $roleDeadline -or
     $state.owner.pid -ne $PID -or $state.owner.created -cne $result.wrapperCreated -or
     $state.owner.exe -ine $result.wrapperExe){throw 'Recovery owner or original deadline changed'}
  $result.observedRecoveryState=$state.state
  $result.recoveryStateProof=@{path=[IO.Path]::GetFullPath($stateFile);sha256=$stateSha}
  return $state
}
try {
  $ownerLease=[IO.File]::Open((Join-Path $launch.work 'maintenance-owner.lock'),[IO.FileMode]::OpenOrCreate,[IO.FileAccess]::ReadWrite,[IO.FileShare]::None)
  $timeout=if($null -ne $launch.timeoutSeconds){$launch.timeoutSeconds}else{5400}
  if($timeout -isnot [long] -and $timeout -isnot [int]){throw 'Maintenance timeout must be an integer.'}
  if($timeout -lt 1 -or $timeout -gt 5400){throw 'Maintenance timeout must be between 1 and 5400 seconds.'}
  if((Get-FileHash -LiteralPath $launch.script -Algorithm SHA256).Hash.ToLowerInvariant() -ne $launch.scriptSha256){throw 'Reviewed maintenance script changed.'}
  Save-Receipt
  if($launch.recoveryPlan){
    if((Get-FileHash -LiteralPath $launch.recoveryPlan -Algorithm SHA256).Hash.ToLowerInvariant() -cne $launch.recoveryPlanSha256){throw 'Recovery plan seal changed; worker was not started'}
    $plan=Get-Content -LiteralPath $launch.recoveryPlan -Raw -Encoding utf8|ConvertFrom-Json
    $controller=Assert-WorkspaceRecoveryController -Plan $plan
    Assert-WorkspaceRecoveryReady -Config $plan.config -Plan $plan
    & $launch.python -B -X utf8 (Join-Path $controller 'maintenance_recovery.py') arm --plan $launch.recoveryPlan --sha $launch.recoveryPlanSha256 --launch $LaunchFile
    if($LASTEXITCODE -ne 0){throw 'Recovery plan could not be armed; worker was not started.'}
    $armed=Get-Content -LiteralPath (Join-Path $launch.work 'recovery-state.json') -Raw -Encoding utf8|ConvertFrom-Json
    $wallAnchor=([DateTimeOffset]::UtcNow-[DateTimeOffset]::UnixEpoch).TotalSeconds
    $clock=[Diagnostics.Stopwatch]::StartNew()
    if($armed.deadline -isnot [double] -and $armed.deadline -isnot [long] -and $armed.deadline -isnot [int]){throw 'Invalid original recovery deadline'}
    $roleDeadline=[double]$armed.deadline
    if([double]::IsNaN($roleDeadline) -or [double]::IsInfinity($roleDeadline) -or $roleDeadline -le $wallAnchor -or $roleDeadline-$wallAnchor -gt $timeout){throw 'Original recovery deadline expired or invalid'}
    $result.recoveryPlanSha256=$launch.recoveryPlanSha256;$result.originalDeadline=$roleDeadline
    $bound=Read-RecoveryEvidence
    if($bound.state -cne 'armed' -or $plan.key -cne $launch.key){throw 'Recovery is not the same armed intent'}
    $null=Remaining-Milliseconds 5
  }
  $job=[Workspace.ProcessJob]::new()
  $start=[Diagnostics.ProcessStartInfo]::new()
  $start.FileName=$launch.python;$start.WorkingDirectory=Split-Path $launch.script -Parent
  $start.UseShellExecute=$false;$start.CreateNoWindow=$true;$start.RedirectStandardInput=$true
  foreach($arg in @('-u',(Join-Path $PSScriptRoot 'maintenance_child.py'),$launch.script,$launch.scriptSha256,$launch.work)){$start.ArgumentList.Add($arg)}
  $process=[Diagnostics.Process]::Start($start)
  $job.Assign($process)
  $result.state='running';$result.pid=$process.Id;$result.processCreated=$process.StartTime.ToUniversalTime().ToFileTimeUtc().ToString();Save-Receipt
  if($null -ne $roleDeadline){$null=Remaining-Milliseconds 5}
  $process.StandardInput.Write("OWNED`n");$process.StandardInput.Flush();$process.StandardInput.Close()
  $waitMs=if($null -ne $roleDeadline){Remaining-Milliseconds 5}else{[int]($timeout*1000)}
  if(-not $process.WaitForExit($waitMs)){
    $result.reason='execution_timeout';$exitCode=124
    throw [TimeoutException]::new('Original role work cutoff exhausted; shared receipt reserve remains')
  }
  $exitCode=$process.ExitCode;$result.exitCode=$exitCode
  if($null -ne $roleDeadline){
    $null=Remaining-Milliseconds 5
    $observed=Read-RecoveryEvidence
    $result.readbackBeforeOwnedClose=$true
    if($exitCode -eq 0){
      if($observed.state -cne 'completed' -or -not $observed.completedAt){throw 'Role exited without confirmed completion'}
      $completed=([DateTimeOffset]::Parse($observed.completedAt)-[DateTimeOffset]::UnixEpoch).TotalSeconds
      if($completed -gt $roleDeadline-5){throw 'Role completion exceeded original work cutoff'}
    }
  }
  $result.state=if($exitCode -eq 0){'completed'}else{'failed'}
  if($exitCode -ne 0){$result.primaryCause=@{type='ChildExit';message=('Bound role worker exited with code '+$exitCode+'; inner cause is unconfirmed')}}
} catch {
  $result.state='failed'
  $message=$_.Exception.Message
  if($message.Length -gt 2048){$message=$message.Substring(0,2048)}
  $result.primaryCause=@{type=$_.Exception.GetType().Name;message=$message};$result.error=$message
  if($exitCode -eq 0 -or $exitCode -eq 1){$exitCode=if($_.Exception -is [TimeoutException]){124}else{1}}
  $result.exitCode=$exitCode
} finally {
  # Observe before closing owned Jobs; no receipt is expected from killed actors.
  if($null -ne $roleDeadline -and -not $result.readbackBeforeOwnedClose){
    try {$null=Remaining-Milliseconds 0;$null=Read-RecoveryEvidence;$result.readbackBeforeOwnedClose=$true}
    catch {$result.readbackBeforeOwnedClose=$false;Add-Secondary 'pre_cleanup_readback' $_.Exception}
  }
  if($process){
    $hasExited=$false
    try {$hasExited=$process.HasExited}catch {Add-Secondary 'before_cleanup_exit_state' $_.Exception}
    if(-not $hasExited){try {$process.StandardInput.Close()}catch {Add-Secondary 'stdin_close' $_.Exception}}
  }
  if($job){try {$job.Dispose()}catch {Add-Secondary 'owned_job_close' $_.Exception};$job=$null}
  if($process){
    $hasExited=$false
    try {$hasExited=$process.HasExited}catch {Add-Secondary 'after_owned_close_exit_state' $_.Exception}
    if(-not $hasExited){
      try {
        # One cleanup wait consumes the same residual D_R; never a new5+5 tail.
        $cleanupMs=if($null -ne $roleDeadline){[Math]::Min(5000,(Remaining-Milliseconds 0))}else{5000}
        if(-not $process.WaitForExit([int]$cleanupMs)){throw [TimeoutException]::new('Owned worker termination unconfirmed within original deadline')}
      }catch {Add-Secondary 'owned_cleanup' $_.Exception}
    }
    try {$process.Dispose()}catch {Add-Secondary 'process_dispose' $_.Exception}
  }
  if($ownerLease){try {$ownerLease.Dispose()}catch {Add-Secondary 'owner_lease_dispose' $_.Exception}}
}
try {
  if($null -ne $roleDeadline){$null=Remaining-Milliseconds 0}
  if($secondary.Count){$result.secondaryErrors=$secondary.ToArray()}
  $result.exitCode=$exitCode;$result.completedAt=[DateTimeOffset]::UtcNow.ToString('o');Save-Receipt
  if($null -ne $roleDeadline){$null=Remaining-Milliseconds 0}
} catch {
  # Lost/late receipt is unknown. The parent preserves this intent and cause.
  [Console]::Error.WriteLine('Bound maintenance terminal receipt unavailable; no replay')
  if($exitCode -eq 0){$exitCode=1}
}
exit $exitCode
