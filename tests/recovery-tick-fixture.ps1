# Synthetic Task Scheduler adapter; production tick, optionally real PRIVATE guardians.
param([Parameter(Mandatory)][string]$Config,[Parameter(Mandatory)][string]$Scripts,[string]$Controller,[string]$Case='start',[ValidateSet('manager','web')][string]$OnlyRole,[switch]$RealPrivateProcess)
$ErrorActionPreference='Stop'
$cfg=Get-Content -LiteralPath $Config -Raw|ConvertFrom-Json
if(-not $cfg.testMode){throw 'Private test config required'}
$fixtureRuntime=$cfg.runtime
$fixtureConfig=$Config
$fixtureScripts=$Scripts
if(-not $Controller){$Controller=$Scripts}
$originalConfig=[IO.File]::ReadAllBytes($Config)
$state=@{Starts=[Collections.Generic.List[object]]::new();Tasks=@{};Failures=0}
$identity=[Security.Principal.WindowsIdentity]::GetCurrent().Name
foreach($role in @('manager','web')){
  $state.Tasks["Agent Workspace $role"]=@{State='Ready';Principal=@{UserId=$identity};Actions=@(@{
    Execute=(Join-Path (Split-Path $cfg.python -Parent) 'pythonw.exe')
    Arguments=('"{0}" --config "{1}" --role {2}' -f (Join-Path $Scripts 'guardian.py'),$Config,$role)
  })}
}
if($OnlyRole){foreach($role in @('manager','web')){if($role -ne $OnlyRole){$state.Tasks["Agent Workspace $role"].State='Disabled'}}}
function Get-ScheduledTask {param($TaskName,$TaskPath,$ErrorAction)$state.Tasks[$TaskName]}
function Start-ScheduledTask {param($TaskName,$TaskPath)
  $record=@{Task=$TaskName}
  if($RealPrivateProcess){
    $task=$state.Tasks[$TaskName]
    $child=Start-Process -FilePath $task.Actions[0].Execute -ArgumentList $task.Actions[0].Arguments -WindowStyle Hidden -PassThru
    $record.Pid=$child.Id;$record.Created=$child.StartTime.ToUniversalTime().ToFileTimeUtc().ToString()
    [IO.File]::AppendAllText((Join-Path $fixtureRuntime 'fixture-owned.jsonl'),(($record|ConvertTo-Json -Compress)+"`n"))
    if($state.Failures -gt 0){
      if(-not $child.WaitForExit(5000)){throw 'Injected invalid config did not fail promptly'}
      $record.ExitCode=$child.ExitCode
      if($child.ExitCode -ne 1){throw 'Expected real guardian failure'}
      $state.Failures--
    }
  }
  $state.Starts.Add($record)
  if($Case -eq 'lost-ack'){throw 'Injected start acknowledgement loss'}
}
function Meta($role,$value){$value|ConvertTo-Json|Set-Content -LiteralPath (Join-Path $fixtureRuntime "$role-process.json") -Encoding utf8NoBOM}
$meta=@{role='manager';state='healthy';guardianPid=2147483647;guardianCreated='1';pid=123;generation='current-generation'}
switch($Case){
  'marker-before-observed' {Meta manager $meta;@{pid=123;token='current-generation'}|ConvertTo-Json|Set-Content -LiteralPath (Join-Path $fixtureRuntime 'manager-stopping.json') -Encoding utf8NoBOM}
  'stale-marker' {Meta manager $meta;@{pid=123;token='old-generation'}|ConvertTo-Json|Set-Content -LiteralPath (Join-Path $fixtureRuntime 'manager-stopping.json') -Encoding utf8NoBOM}
  'foreign-marker' {Meta manager $meta;@{pid=456;token='current-generation'}|ConvertTo-Json|Set-Content -LiteralPath (Join-Path $fixtureRuntime 'manager-stopping.json') -Encoding utf8NoBOM}
  'array-metadata' {[IO.File]::WriteAllText((Join-Path $fixtureRuntime 'manager-process.json'),('['+($meta|ConvertTo-Json -Compress)+']'))}
  'retry-budget' {if(-not $RealPrivateProcess){throw 'Real private process required'};$state.Tasks['Agent Workspace web'].State='Disabled';$state.Failures=11}
  'intentional' {$meta.state='stopped';Meta manager $meta}
  'stopping' {$meta.state='stopping';Meta manager $meta}
  'live' {$meta.guardianPid=$PID;$meta.guardianCreated=(Get-Process -Id $PID).StartTime.ToUniversalTime().ToFileTimeUtc().ToString();Meta manager $meta}
  'legacy-live' {$meta.guardianPid=$PID;$meta.Remove('guardianCreated');Meta manager $meta}
  'pid-reused' {$meta.guardianPid=$PID;Meta manager $meta}
  'unknown-metadata' {Meta manager @{role='manager';state='not-recognized';guardianPid=2147483647}}
  'invalid-metadata' {[IO.File]::WriteAllText((Join-Path $fixtureRuntime 'manager-process.json'),'{')}
  'oversize-metadata' {[IO.File]::WriteAllText((Join-Path $fixtureRuntime 'manager-process.json'),('x'*17000))}
  'disabled' {$state.Tasks['Agent Workspace manager'].State='Disabled'}
  'running' {$state.Tasks['Agent Workspace manager'].State='Running'}
  'queued' {$state.Tasks['Agent Workspace manager'].State='Queued'}
  'foreign-owner' {$state.Tasks['Agent Workspace manager'].Principal.UserId='someone-else'}
  'changed-command' {$state.Tasks['Agent Workspace manager'].Actions[0].Arguments='owner replacement'}
  'missing-task' {$state.Tasks.Remove('Agent Workspace manager')}
}
$before=[IO.File]::ReadAllBytes($Config)
$held=$null
if($Case -eq 'lease'){$held=[IO.File]::Open((Join-Path $fixtureRuntime 'service-recovery.lock'),[IO.FileMode]::OpenOrCreate,[IO.FileAccess]::ReadWrite,[IO.FileShare]::None)}
try {
  if($Case -eq 'retry-budget'){
    $cfg._testSupervision.startup=-1
    $cfg|ConvertTo-Json -Depth 20|Set-Content -LiteralPath $Config -Encoding utf8NoBOM
    for($attempt=0;$attempt -lt 11;$attempt++){& (Join-Path $Controller 'Recover-WorkspaceServices.ps1') -Config $Config}
    [IO.File]::WriteAllBytes($Config,$originalConfig)
  }
  & (Join-Path $Controller 'Recover-WorkspaceServices.ps1') -Config $Config
}finally{if($held){$held.Dispose()};if($Case -eq 'retry-budget'){[IO.File]::WriteAllBytes($Config,$originalConfig)}}
$file=Join-Path $fixtureRuntime 'service-recovery-status.json'
$receipt=if(Test-Path -LiteralPath $file){Get-Content -LiteralPath $file -Raw|ConvertFrom-Json}else{$null}
if(-not [Linq.Enumerable]::SequenceEqual([byte[]]$before,[byte[]][IO.File]::ReadAllBytes($Config))){throw 'Recovery changed owner config'}
@{Starts=@($state.Starts);Receipt=$receipt;RealTaskChanges=0;ConfigUnchanged=$true;Case=$Case}|ConvertTo-Json -Depth 12 -Compress
