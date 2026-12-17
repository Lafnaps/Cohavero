# Immutable Scheduler definitions and append-only selection records. No task update/delete.
function Get-WorkspaceTextSha([string]$Text){[Convert]::ToHexString([Security.Cryptography.SHA256]::HashData([Text.Encoding]::UTF8.GetBytes($Text))).ToLowerInvariant()}
function Get-WorkspaceFileSha([string]$Path){
  if($env:AW_TEST_TASK_DB -or $env:AW_TEST_SCHEDULER_ADAPTER){return (Get-FileHash -LiteralPath $Path -Algorithm SHA256).Hash.ToLowerInvariant()}
  [Convert]::ToHexString([Security.Cryptography.SHA256]::HashData([IO.File]::ReadAllBytes($Path))).ToLowerInvariant()
}
$script:WorkspaceScheduleFolder=$null
function Get-WorkspaceScheduleFolder(){
  if(-not $script:WorkspaceScheduleFolder){
    $svc=New-Object -ComObject 'Schedule.Service';$svc.Connect()
    $script:WorkspaceScheduleFolder=$svc.GetFolder('\')
  }
  return $script:WorkspaceScheduleFolder
}
function Read-WorkspaceSmallJson([string]$Path){
  if((Get-Item -LiteralPath $Path).Length -gt 4194304){throw 'Generation metadata exceeds limit'}
  $value=[IO.File]::ReadAllText($Path)|ConvertFrom-Json -NoEnumerate
  if($value -isnot [Management.Automation.PSCustomObject]){throw 'Invalid generation metadata'}
  return $value
}
function Publish-WorkspaceImmutableJson($Path,$Value){
  $temp=$Path+'.'+[guid]::NewGuid().ToString('N')+'.next'
  Write-WorkspaceJson -Path $temp -Value $Value -CreateNew
  # A concurrently appearing owner record wins; never replace it.
  [IO.File]::Move($temp,$Path,$false)
}
# Finite capacity extension; immutable history is never removed or renumbered.
$script:WorkspaceGenerationCapacity=256
function Get-WorkspaceBindingFiles([string]$Directory){
  if(-not [IO.Directory]::Exists($Directory)){return @()}
  $rows=[Collections.Generic.List[IO.FileInfo]]::new()
  foreach($path in [IO.Directory]::EnumerateFileSystemEntries($Directory,'*.json')){
    if($rows.Count -ge $script:WorkspaceGenerationCapacity){throw 'Generation chain requires reviewed retention'}
    $attributes=[IO.File]::GetAttributes($path)
    if(($attributes -band [IO.FileAttributes]::ReparsePoint) -or ($attributes -band [IO.FileAttributes]::Directory)){throw 'Unknown generation binding entry'}
    $rows.Add([IO.FileInfo]::new($path))
  }
  return @($rows|Sort-Object Name)
}
function Get-WorkspaceGeneration($Runtime){
  $root=Join-Path ([IO.Path]::GetFullPath($Runtime)) 'task-generations'
  $commits=Join-Path $root 'bindings'
  if(-not [IO.Directory]::Exists($commits)){return $null}
  $files=@(Get-WorkspaceBindingFiles $commits)
  $metadataBytes=0L
  $previous='';$sequence=0;$selected=$null;$committed=@()
  foreach($file in $files){
    $sequence++;if($file.Name -cne ('{0:D8}.json' -f $sequence)){throw 'Generation chain has a gap or unknown record'}
    $metadataBytes+=$file.Length
    if($metadataBytes -gt 16777216){throw 'Generation metadata budget exceeded'}
    $v=Read-WorkspaceSmallJson $file.FullName
    if($v.Version -ne 1 -or $v.Parent -cne $previous -or $v.Sequence -ne $sequence -or $v.Generation -cnotmatch '^[a-zA-Z0-9][a-zA-Z0-9.-]{7,63}$'){throw 'Generation chain changed'}
    $manifestFile=Join-Path $root ($v.Generation+'\manifest.json')
    $metadataBytes+=(Get-Item -LiteralPath $manifestFile).Length
    if($metadataBytes -gt 16777216){throw 'Generation metadata budget exceeded'}
    if((Get-WorkspaceFileSha $manifestFile) -cne $v.ManifestSha256){throw 'Generation manifest changed'}
    $selected=Read-WorkspaceSmallJson $manifestFile
    if($selected.Version -ne 2 -or $selected.Generation -cne $v.Generation -or -not $selected.Installed){throw 'Incomplete generation'}
    $previous=Get-WorkspaceFileSha $file.FullName;$committed+=$v.Generation
  }
  if($selected){return [pscustomobject]@{Record=$selected;Sequence=$sequence;Sha256=$previous;Committed=$committed}}
  return $null
}
function Get-WorkspaceTaskReference($Name,$Role){
  if($env:AW_TEST_TASK_DB -or $env:AW_TEST_SCHEDULER_ADAPTER){
    $task=Get-ScheduledTask -TaskName $Name -TaskPath '\' -ErrorAction SilentlyContinue
    if(-not $task){return [pscustomobject]@{Name=$Name;Role=$Role;Exists=$false;Sha256='';Disabled=$false}}
    $identity=[Security.Principal.WindowsIdentity]::GetCurrent()
    if($task.Principal.UserId -notin @($identity.Name,$identity.User.Value,$env:USERNAME,"$env:COMPUTERNAME\$env:USERNAME")){throw "Task has another owner: $Name"}
    return [pscustomobject]@{Name=$Name;Role=$Role;Exists=$true;Sha256=(Get-WorkspaceTextSha (Export-ScheduledTask -TaskName $Name -TaskPath '\'));Disabled=($task.State -eq 'Disabled')}
  }
  $comTask=$null
  try{$comTask=(Get-WorkspaceScheduleFolder).GetTask("\$Name")}catch{}
  if(-not $comTask){return [pscustomobject]@{Name=$Name;Role=$Role;Exists=$false;Sha256='';Disabled=$false}}
  $identity=[Security.Principal.WindowsIdentity]::GetCurrent()
  $uid=$comTask.Definition.Principal.UserId
  if($uid -notin @($identity.Name,$identity.User.Value,$env:USERNAME,"$env:COMPUTERNAME\$env:USERNAME")){throw "Task has another owner: $Name"}
  return [pscustomobject]@{Name=$Name;Role=$Role;Exists=$true;Sha256=(Get-WorkspaceTextSha $comTask.Xml);Disabled=(-not $comTask.Enabled -or $comTask.State -eq 1)}
}
function Assert-WorkspaceTaskReference($Reference){
  $actual=Get-WorkspaceTaskReference $Reference.Name $Reference.Role
  if($actual.Exists -ne $Reference.Exists -or $actual.Sha256 -cne $Reference.Sha256 -or $actual.Disabled -ne $Reference.Disabled){throw "Owner task decision changed; preserved: $($Reference.Name)"}
}
function Assert-WorkspaceGenerationRole($Selection,$Generation,$Role){
  if(-not $Selection -or $Selection.Record.Generation -cne $Generation){throw 'Inactive or unconfirmed Scheduler generation'}
  $record=$Selection.Record
  if($Role -notin @('manager','web','backup','recovery')){throw 'Unknown Scheduler role'}
  foreach($anchor in @($record.Anchors|Where-Object Role -EQ $Role)){Assert-WorkspaceTaskReference $anchor}
  $ref=$record.Tasks.$Role
  if(-not $ref -or $ref.Disabled){throw 'Task is disabled by the owner'}
  Assert-WorkspaceTaskReference $ref
  if($env:AW_TEST_TASK_DB -or $env:AW_TEST_SCHEDULER_ADAPTER){
    $task=Get-ScheduledTask -TaskName $ref.Name -TaskPath '\' -ErrorAction Stop
    if($task.State -notin @('Ready','Running')){throw 'Unknown Scheduler state'}
  }else{
    $comTask=(Get-WorkspaceScheduleFolder).GetTask("\$($ref.Name)")
    if($comTask.State -notin @(3,4)){throw 'Unknown Scheduler state'}
  }
}
function Get-WorkspaceCanonicalTaskXml([string]$Xml){
  $service=New-Object -ComObject 'Schedule.Service';$service.Connect()
  $definition=$service.NewTask(0);$definition.XmlText=$Xml
  $document=[xml]::new();$document.PreserveWhitespace=$false;$document.LoadXml($definition.XmlText)
  foreach($name in @('URI','Date')){
    $node=$document.SelectSingleNode("/*[local-name()='Task']/*[local-name()='RegistrationInfo']/*[local-name()='$name']")
    if($node){[void]$node.ParentNode.RemoveChild($node)}
  }
  # Registration/export can resolve the same account name to a SID. Compare
  # identities, while retaining every other owner-controlled XML field.
  foreach($node in $document.SelectNodes("/*[local-name()='Task']/*[local-name()='Principals']/*[local-name()='Principal']/*[local-name()='UserId'] | /*[local-name()='Task']/*[local-name()='Triggers']/*[local-name()='LogonTrigger']/*[local-name()='UserId']")){
    $account=$node.InnerText
    $sid=if($account -match '^S-1-'){
      [Security.Principal.SecurityIdentifier]::new($account)
    }else{
      [Security.Principal.NTAccount]::new($account).Translate([Security.Principal.SecurityIdentifier])
    }
    $node.InnerText=$sid.Value
  }
  return $document.OuterXml
}
function Register-WorkspaceTaskCreate($Name,$Xml,$Credential,$Boot,[switch]$PassThru){
  $service=New-Object -ComObject 'Schedule.Service';$service.Connect();$folder=$service.GetFolder('\')
  $user=if($Boot){$Credential.UserName}else{[Security.Principal.WindowsIdentity]::GetCurrent().Name}
  $password=if($Boot){$Credential.GetNetworkCredential().Password}else{$null}
  try{
    $registered=$folder.RegisterTask($Name,$Xml,2,$user,$password,$(if($Boot){1}else{3}),$null)
    if($PassThru){return $registered}
  }finally{$password=$null}
}
function New-WorkspaceGenerationXml($Role,$Generation,$Config,$Controller,$Pythonw,$Identity,$Boot,$Disabled){
  function Escape([string]$s){[Security.SecurityElement]::Escape($s)}
  $enabled=if($Disabled){'false'}else{'true'};$logon=if($Boot){'Password'}else{'InteractiveToken'}
  $trigger=if($Boot){'<BootTrigger><Enabled>true</Enabled></BootTrigger>'}else{'<LogonTrigger><Enabled>true</Enabled><UserId>'+(Escape $Identity)+'</UserId></LogonTrigger>'}
  $limit='PT0S';$restart=''
  if($Role -eq 'backup'){$limit='PT1H';$restart='';$trigger='<CalendarTrigger><StartBoundary>'+((Get-Date).Date.AddHours(4).AddMinutes(35).ToString('s'))+'</StartBoundary><Enabled>true</Enabled><ScheduleByDay><DaysInterval>1</DaysInterval></ScheduleByDay></CalendarTrigger>'}
  if($Role -eq 'recovery'){$limit='PT210S';$restart='';$trigger='<TimeTrigger><Repetition><Interval>PT1M</Interval><StopAtDurationEnd>false</StopAtDurationEnd></Repetition><StartBoundary>'+((Get-Date).AddMinutes(1).ToString('s'))+'</StartBoundary><Enabled>true</Enabled></TimeTrigger>'}
  $arguments='"{0}" --config "{1}" --generation "{2}" --role {3}' -f (Join-Path $Controller 'scheduled_entry.py'),$Config,$Generation,$Role
  # Registration on current Windows can select the unified engine when the
  # property is omitted, unlike NewTask's in-memory default. Pin the choice;
  # never erase this owner-controlled property from the comparison.
  return '<Task version="1.3" xmlns="http://schemas.microsoft.com/windows/2004/02/mit/task"><RegistrationInfo><Description>Agent Workspace generation '+(Escape $Generation)+' '+$Role+'</Description></RegistrationInfo><Triggers>'+$trigger+'</Triggers><Principals><Principal id="Owner"><UserId>'+(Escape $Identity)+'</UserId><LogonType>'+$logon+'</LogonType><RunLevel>LeastPrivilege</RunLevel></Principal></Principals><Settings><MultipleInstancesPolicy>IgnoreNew</MultipleInstancesPolicy><DisallowStartIfOnBatteries>false</DisallowStartIfOnBatteries><StopIfGoingOnBatteries>false</StopIfGoingOnBatteries><StartWhenAvailable>true</StartWhenAvailable><UseUnifiedSchedulingEngine>true</UseUnifiedSchedulingEngine><Enabled>'+$enabled+'</Enabled><ExecutionTimeLimit>'+$limit+'</ExecutionTimeLimit>'+$restart+'</Settings><Actions Context="Owner"><Exec><Command>'+(Escape $Pythonw)+'</Command><Arguments>'+(Escape $arguments)+'</Arguments><WorkingDirectory>'+(Escape $Controller)+'</WorkingDirectory></Exec></Actions></Task>'
}
