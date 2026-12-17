# Private filesystem + Task Scheduler stubs. No real task changes or passwords.
param([Parameter(Mandatory)][string]$Root,[Parameter(Mandatory)][string]$Case,[Parameter(Mandatory)][string]$Scripts,[Parameter(Mandatory)][string]$Node,[Parameter(Mandatory)][string]$Python)
$ErrorActionPreference='Stop'
$identity=[Security.Principal.WindowsIdentity]::GetCurrent().Name
$config=@{node=$Node;python=$Python}
foreach($k in @('runtime','work','cache','projects','kit','userRoot')){$config[$k]=Join-Path $Root $k;New-Item -ItemType Directory -Path $config[$k] -Force | Out-Null}
$file=Join-Path $Root 'config.json'
if($Case -eq 'invalid-executable'){$config.node=$config.runtime}
$config|ConvertTo-Json|Set-Content -LiteralPath $file -Encoding utf8NoBOM
$fixtureWorkRoot=$config.work
$fixtureRuntimeRoot=$config.runtime
$beforeConfig=[IO.File]::ReadAllBytes($file)
$state=@{Tasks=@{};Attempts=0;Registrations=[Collections.Generic.List[string]]::new();FailAt=0;ExportFail=$false;ChangedOnFailure=$false}
foreach($name in @('Agent Workspace manager','Agent Workspace web','Agent Workspace backup')){$state.Tasks[$name]=@{Principal=@{UserId=$identity;LogonType='Interactive'};Xml="<Task><Old>$name</Old></Task>"}}
$prior=@{};foreach($name in $state.Tasks.Keys){$prior[$name]=$state.Tasks[$name].Xml}
foreach($role in @('manager','web','backup')){[IO.File]::WriteAllText((Join-Path $config.runtime "task-$role.xml"),"old metadata $role")}
[IO.File]::WriteAllText((Join-Path $config.runtime 'installation.json'),'old installation receipt')
if($Case -eq 'metadata-failure'){[IO.File]::WriteAllText((Join-Path $config.runtime 'task-manager.xml'),'')}
function New-ScheduledTaskPrincipal {param($UserId,$LogonType,$RunLevel)@{UserId=$UserId;LogonType=$LogonType;RunLevel=$RunLevel}}
function New-ScheduledTaskSettingsSet {param($MultipleInstances,$ExecutionTimeLimit,$RestartCount,$RestartInterval,[switch]$StartWhenAvailable,[switch]$AllowStartIfOnBatteries,[switch]$DontStopIfGoingOnBatteries)@{MultipleInstances=$MultipleInstances;ExecutionTimeLimit=$ExecutionTimeLimit;RestartCount=$RestartCount}}
function New-ScheduledTaskAction {param($Execute,$Argument,$WorkingDirectory)@{Execute=$Execute;Argument=$Argument;WorkingDirectory=$WorkingDirectory}}
function New-ScheduledTaskTrigger {param([switch]$AtLogOn,$User,[switch]$AtStartup,[switch]$Daily,[switch]$Once,$At,$RepetitionInterval)@{Boot=[bool]$AtStartup;Logon=[bool]$AtLogOn;Daily=[bool]$Daily;Once=[bool]$Once;RepetitionInterval=$RepetitionInterval}}
function New-ScheduledTask {param($Action,$Trigger,$Settings,$Principal,$Description)@{Action=$Action;Trigger=$Trigger;Principal=$Principal;Settings=$Settings}}
function Get-ScheduledTask {param($TaskName,$TaskPath,$ErrorAction)$state.Tasks[$TaskName]}
function Export-ScheduledTask {param($TaskName,$TaskPath)
  if($Case -eq 'metadata-owner-change' -and $state.Attempts -ge 3 -and -not $state.ChangedOnFailure){[IO.File]::WriteAllText((Join-Path $fixtureRuntimeRoot 'installation.json'),'new owner metadata');$state.ChangedOnFailure=$true}
  if($state.ExportFail -and $state.Attempts -eq 4 -and $TaskName -eq 'Agent Workspace manager'){$state.ExportFail=$false;throw 'Injected post-registration export failure'}
  $state.Tasks[$TaskName].Xml
}
function Register-ScheduledTask {param($TaskName,$TaskPath,$InputObject,$Xml,$User,$Password,[switch]$Force)
  $state.Attempts++
  if($state.FailAt -eq $state.Attempts){
    if($Case -eq 'owner-task-change'){$state.Tasks['Agent Workspace manager'].Xml='<Task><Owner>new decision</Owner></Task>'}
    throw 'Injected registration failure'
  }
  if($Xml){
    if($Case -eq 'owner-rollback-race'){$state.Tasks[$TaskName].Xml='<Task><Owner>last instant edit</Owner></Task>'}
    $state.Tasks[$TaskName]=@{Principal=@{UserId=$identity;LogonType='Interactive'};Xml=$Xml}
  }
  else{$state.Tasks[$TaskName]=@{State=$(if($InputObject.Settings.Enabled -eq $false){'Disabled'}else{'Ready'});Principal=$InputObject.Principal;Definition=$InputObject;Xml=('<Task><New>'+$TaskName+'</New></Task>')}}
  if($Case -eq 'kill-during-registration' -and $state.Attempts -eq 3){
    $state.Tasks|ConvertTo-Json -Depth 15|Set-Content -LiteralPath (Join-Path $fixtureWorkRoot 'interrupted-install.json') -Encoding utf8NoBOM
    Start-Sleep -Seconds 90
    throw 'Fixture was not terminated at the injected crash window'
  }
  $state.Registrations.Add($TaskName)
}
function Unregister-ScheduledTask {param($TaskName,$TaskPath,[switch]$Confirm)$state.Tasks.Remove($TaskName)}
function Start-ScheduledTask {param($TaskName)
  if($Case -eq 'launch-ack-error'){
    [IO.File]::WriteAllText((Join-Path $fixtureWorkRoot 'maintenance-result.json'),' {"state":"completed","pid":123,"proof":"worker-finished"}')
    throw 'Injected lost start acknowledgement'
  }
}
$caught=''
switch($Case){
  'installer-lock' {
    $held=[IO.File]::Open((Join-Path $config.runtime 'task-installation.lock'),[IO.FileMode]::OpenOrCreate,[IO.FileAccess]::ReadWrite,[IO.FileShare]::None)
    try{try{& (Join-Path $Scripts 'Install-Workspace.ps1') -Config $file -UserOnly | Out-Null}catch{$caught=$_.Exception.Message}}finally{$held.Dispose()}
    if(-not $caught -or $state.Registrations.Count){throw 'Concurrent installer was not blocked before task mutations'}
  }
  'relative-config' {
    Push-Location -LiteralPath $Root
    try {& (Join-Path $Scripts 'Install-Workspace.ps1') -Config 'config.json' -UserOnly | Out-Null}finally{Pop-Location}
    foreach($name in $state.Tasks.Keys){if($state.Tasks[$name].Definition.Action.Argument -notlike ('*"'+$file+'"*')){throw 'Scheduled command retains relative config path'}}
  }
  'launch-ack-error' {
    $script=Join-Path $Root 'fixture.py';[IO.File]::WriteAllText($script,'print("synthetic")')
    try {& (Join-Path $Scripts 'Start-WorkspaceMaintenance.ps1') -Script $script -WorkDirectory $config.work -Key 'fixture-intent' -Config $file | Out-Null}catch{$caught=$_.Exception.Message}
    if(-not $caught){throw 'Injected error not raised'}
    $result=Get-Content -LiteralPath (Join-Path $config.work 'maintenance-result.json') -Raw|ConvertFrom-Json
    if($result.state -ne 'completed' -or $result.proof -ne 'worker-finished'){throw 'Worker receipt overwritten by launch wrapper'}
  }
  'duplicate-launch' {
    $script=Join-Path $Root 'fixture.py';[IO.File]::WriteAllText($script,'print("synthetic")')
    & (Join-Path $Scripts 'Start-WorkspaceMaintenance.ps1') -Script $script -WorkDirectory $config.work -Key 'fixture-intent' -Config $file | Out-Null
    $launch=Get-Content -LiteralPath (Join-Path $config.work 'maintenance-launch.json') -Raw
    $attempts=$state.Attempts
    try {& (Join-Path $Scripts 'Start-WorkspaceMaintenance.ps1') -Script $script -WorkDirectory $config.work -Key 'fixture-intent' -Config $file | Out-Null}catch{$caught=$_.Exception.Message}
    if(-not $caught -or $state.Attempts -ne $attempts -or (Get-Content -LiteralPath (Join-Path $config.work 'maintenance-launch.json') -Raw) -cne $launch){throw 'Duplicate launch mutated original intent'}
  }
  default {
    if($Case -eq 'disabled-task'){$state.Tasks['Agent Workspace manager'].State='Disabled'}
    if($Case -eq 'export-failure'){$state.ExportFail=$true}
    if($Case -eq 'registration-failure'){$state.FailAt=2}
    if($Case -eq 'owner-task-change'){$state.FailAt=2}
    if($Case -eq 'owner-rollback-race'){$state.FailAt=2}
    if($Case -eq 'foreign-owner'){$state.Tasks['Agent Workspace web'].Principal.UserId='fixture-other-owner'}
    $prepare=($Case -eq 'prepare' -or $Case -eq 'invalid-executable')
    $heldReceipt=if($Case -eq 'metadata-failure'){[IO.File]::Open((Join-Path $config.runtime 'installation.json'),[IO.FileMode]::Open,[IO.FileAccess]::Read,[IO.FileShare]::Read)}else{$null}
    try{try{& (Join-Path $Scripts 'Install-Workspace.ps1') -Config $file -UserOnly -PrepareOnly:$prepare | Out-Null}catch{$caught=$_.Exception.Message}}finally{if($heldReceipt){$heldReceipt.Dispose()}}
    if($Case -in @('registration-failure','export-failure','metadata-failure','metadata-owner-change','foreign-owner','invalid-executable') -and -not $caught){throw 'Expected validation or injected error'}
    if($Case -in @('registration-failure','export-failure','metadata-failure','metadata-owner-change')){
      foreach($name in $prior.Keys){if($state.Tasks[$name].Xml -cne $prior[$name]){throw "Task not restored: $name"}}
      $expectedReceipt=if($Case -eq 'metadata-owner-change'){'new owner metadata'}else{'old installation receipt'}
      if((Get-Content -LiteralPath (Join-Path $config.runtime 'installation.json') -Raw) -cne $expectedReceipt){throw 'Installation metadata not preserved'}
      foreach($role in @('manager','web','backup')){if(-not(Test-Path -LiteralPath (Join-Path $config.runtime "task-$role.xml"))){throw 'Task metadata file removed'};$expected=if($Case -eq 'metadata-failure' -and $role -eq 'manager'){''}else{"old metadata $role"};if([IO.File]::ReadAllText((Join-Path $config.runtime "task-$role.xml")) -cne $expected){throw 'Task metadata not preserved'}}
    }
    if($Case -in @('prepare','invalid-executable','foreign-owner') -and $state.Registrations.Count){throw 'Preflight registered tasks'}
    if($Case -eq 'owner-task-change'){
      if(-not $caught){throw 'Injected failure was not reported'}
      if($state.Tasks['Agent Workspace manager'].Xml -cne '<Task><Owner>new decision</Owner></Task>'){throw 'Rollback overwrote new owner task decision'}
      if($state.Tasks['Agent Workspace web'].Xml -cne $prior['Agent Workspace web']){throw 'Untouched task changed'}
      $result=Get-ChildItem -LiteralPath (Join-Path $fixtureWorkRoot 'task-installations') -Filter result.json -Recurse|Select-Object -First 1|Get-Content -Raw|ConvertFrom-Json
      if($result.RolledBack -or -not ($result.RollbackErrors -match 'preserved')){throw 'Unknown owner task change was falsely reported as rolled back'}
    }
    if($Case -eq 'owner-rollback-race'){
      if(-not $caught){throw 'Injected registration failure was not reported'}
      if($state.Tasks['Agent Workspace manager'].Xml -cne '<Task><Owner>last instant edit</Owner></Task>'){throw 'Rollback lost the owner edit after comparison'}
    }
    if($Case -eq 'disabled-task' -and $state.Tasks['Agent Workspace manager'].Definition.Settings.Enabled -ne $false){throw 'Reinstall lost owner-disabled task'}
    if($Case -eq 'success-repeat'){
      if($caught){throw $caught}
      & (Join-Path $Scripts 'Install-Workspace.ps1') -Config $file -UserOnly | Out-Null
      if($state.Tasks.Count -ne 4){throw 'Repeated installation added extra tasks'}
      $recovery=$state.Tasks['Agent Workspace recovery'].Definition
      if(-not $recovery.Trigger.Once -or $recovery.Trigger.RepetitionInterval.TotalSeconds -ne 60 -or $recovery.Settings.ExecutionTimeLimit.TotalSeconds -ne 45){throw 'Missing bounded periodic recovery independent of restart count'}
      foreach($role in @('manager','web','backup')){if([IO.Path]::GetFileName($state.Tasks["Agent Workspace $role"].Definition.Action.Execute) -ne 'pythonw.exe'){throw 'Service still masks exit status behind console host'}}
      $record=Get-Content -LiteralPath (Join-Path $config.runtime 'installation.json') -Raw|ConvertFrom-Json
      if(-not $record.Installed -or $record.Scope -ne 'CurrentUserLogon'){throw 'Missing successful receipt'}
    }
    if($Case -in @('recovery-ready','recovery-disabled','recovery-changed','recovery-incomplete')){
      if($caught){throw $caught}
      . (Join-Path $Scripts 'Workspace.Recovery.ps1')
      $receipt=Get-Content -LiteralPath (Join-Path $config.runtime 'installation.json') -Raw|ConvertFrom-Json
      $plan=[pscustomobject]@{controller=[pscustomobject]@{path=$receipt.RecoveryController};roles=[pscustomobject]@{manager=@{}}}
      if($Case -eq 'recovery-disabled'){$state.Tasks['Agent Workspace recovery'].State='Disabled'}
      if($Case -eq 'recovery-changed'){$state.Tasks['Agent Workspace recovery'].Xml='<Task>owner change</Task>'}
      if($Case -eq 'recovery-incomplete'){$receipt.RecoveryController='previous version';$receipt|ConvertTo-Json -Depth 8|Set-Content -LiteralPath (Join-Path $config.runtime 'installation.json') -Encoding utf8NoBOM}
      $denied='';try{Assert-WorkspaceRecoveryReady -Config $file -Plan $plan}catch{$denied=$_.Exception.Message}
      if($Case -eq 'recovery-ready' -and $denied){throw $denied}
      if($Case -ne 'recovery-ready' -and -not $denied){throw 'Unsafe recovery prerequisite accepted'}
    }
    if($Case -in @('registration-failure','export-failure','metadata-failure','metadata-owner-change')){
      if($state.Tasks.ContainsKey('Agent Workspace recovery') -or (Test-Path -LiteralPath (Join-Path $config.runtime 'task-recovery.xml'))){throw 'Failed install leaked new recovery task or metadata'}
    }
  }
}
if(-not [Linq.Enumerable]::SequenceEqual([byte[]]$beforeConfig,[byte[]][IO.File]::ReadAllBytes($file))){throw 'Config changed'}
@{Accepted=$true;Case=$Case;Caught=$caught;RealTaskChanges=0;Registrations=$state.Registrations.Count;ConfigUnchanged=$true;Root=$Root}|ConvertTo-Json -Compress
