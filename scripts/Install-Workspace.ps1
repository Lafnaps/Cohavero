#requires -Version 7
[CmdletBinding()]
param([string]$Config=$(if($env:AW_CONFIG){$env:AW_CONFIG}else{Join-Path ([Environment]::GetFolderPath('UserProfile')) '.cohavero/config.json'}),[switch]$UserOnly,[switch]$Boot,[pscredential]$Credential,[switch]$PrepareOnly,[string]$Generation,[switch]$AcceptRetiredLegacyAnchors)
$ErrorActionPreference='Stop'
$Config=(Resolve-Path -LiteralPath $Config).Path
. (Join-Path $PSScriptRoot 'Workspace.Files.ps1')
. (Join-Path $PSScriptRoot 'Workspace.Generations.ps1')
. (Join-Path $PSScriptRoot 'Workspace.Recovery.ps1')
$cfg=Get-Content -LiteralPath $Config -Raw -Encoding utf8|ConvertFrom-Json
$identity=[Security.Principal.WindowsIdentity]::GetCurrent().Name
if($Boot -eq $UserOnly){throw 'Choose exactly one of Boot or UserOnly; S4U is unsupported.'}
if($Boot -and $Credential -and $Credential.UserName -notin @($identity,$env:USERNAME,"$env:COMPUTERNAME\$env:USERNAME")){throw 'Boot must use the current owner account.'}
foreach($key in @('runtime','work','cache','projects','kit','userRoot')){if(-not(Test-Path -LiteralPath $cfg.$key -PathType Container)){throw "Required directory is unavailable: $key"}}
foreach($key in @('node','python')){if(-not(Test-Path -LiteralPath $cfg.$key -PathType Leaf)){throw "Required executable file is unavailable: $key"}}
$pythonw=Join-Path (Split-Path $cfg.python -Parent) 'pythonw.exe'
if(-not(Test-Path -LiteralPath $pythonw -PathType Leaf)){throw 'pythonw.exe is required for truthful hidden process exit.'}
if($PrepareOnly){
  [pscustomobject]@{Prepared=$true;Identity=$identity;Mode=$(if($Boot){'PasswordBoot'}else{'InteractiveLogon'});RequiresCredential=[bool]$Boot;RequiresGeneration=$true;Config=$Config}|ConvertTo-Json -Compress
  return
}
if($Generation -cnotmatch '^[a-zA-Z0-9][a-zA-Z0-9.-]{7,63}$'){throw 'An explicit stable -Generation is required; never replace an unknown installation with a new key.'}
if($Boot -and -not $Credential){throw 'Boot requires the owner credential; it is sent only to Task Scheduler.'}
$lease=[IO.File]::Open((Join-Path $cfg.runtime 'task-installation.lock'),[IO.FileMode]::OpenOrCreate,[IO.FileAccess]::ReadWrite,[IO.FileShare]::None)
try{
  $selection=Get-WorkspaceGeneration $cfg.runtime
  $root=Join-Path $cfg.runtime 'task-generations';$directory=Join-Path $root $Generation
  $scope=if($UserOnly){'CurrentUserLogon'}else{'OwnerPasswordBoot'}
  if($selection -and $selection.Record.Generation -ceq $Generation){
    if($selection.Record.Config -ine $Config -or $selection.Record.Scope -cne $scope){throw 'Selected generation request changed'}
    # Lost final acknowledgement is read-only, even if the owner changed tasks.
    $issues=@()
    if($selection.Record.LegacyBootstrap){
      try{
        if((Get-FileHash -LiteralPath $selection.Record.LegacyBootstrap -Algorithm SHA256).Hash.ToLowerInvariant() -cne $selection.Record.LegacyBootstrapSha256){throw 'Legacy bootstrap receipt changed; reconciliation required'}
      }catch{$issues+=$_.Exception.Message}
    }
    foreach($reference in @($selection.Record.Anchors)+@($selection.Record.Tasks.PSObject.Properties.Value)){
      try{Assert-WorkspaceTaskReference $reference}catch{$issues+=$_.Exception.Message}
    }
    try{
      $plan=[pscustomobject]@{config=$Config;controller=[pscustomobject]@{path=$selection.Record.RecoveryController;sha256=(Split-Path $selection.Record.RecoveryController -Leaf)}}
      [void](Assert-WorkspaceRecoveryController $plan)
    }catch{$issues+=$_.Exception.Message}
    Write-Output ([pscustomobject]@{Installed=($issues.Count -eq 0);Selected=$true;AlreadySelected=$true;Generation=$Generation;TaskMutations=0;RequiresReconciliation=($issues.Count -gt 0);Issues=$issues});return
  }
  if(Test-Path -LiteralPath $directory){throw 'Generation already has an unknown or historical outcome; inspect it, do not replay registration.'}
  if($selection -and $selection.Sequence -ge $script:WorkspaceGenerationCapacity){throw 'Generation retention review is required before creating more tasks.'}
  if(Test-Path -LiteralPath $root){
    foreach($old in @(Get-ChildItem -LiteralPath $root -Directory|Where-Object Name -NE 'bindings')){
      if((Test-Path -LiteralPath (Join-Path $old.FullName 'request.json')) -and $old.Name -notin @($selection.Committed)){throw 'An unselected installation is unresolved; do not create a replacement intent.'}
    }
  }
  $anchors=[Collections.Generic.List[object]]::new();$disabled=@{}
  if($selection){foreach($reference in $selection.Record.Anchors){
    $isLegacyAnchor=($reference.Name -ceq "Agent Workspace $($reference.Role)")
    if($AcceptRetiredLegacyAnchors -and $isLegacyAnchor -and $reference.Exists){
      $actualLegacy=Get-WorkspaceTaskReference $reference.Name $reference.Role
      if(-not $actualLegacy.Exists){
        $anchors.Add($actualLegacy)
        continue
      }
    }
    Assert-WorkspaceTaskReference $reference
    # Only legacy names and the immediate predecessor need to guard activation.
    # Older immutable generations are inactive; retain their bytes, not an O(n)
    # Scheduler query chain on every service retry.
    if($isLegacyAnchor){$anchors.Add($reference)}
  }}
  foreach($role in @('manager','web','backup','recovery')){
    $name=if($selection){$selection.Record.Tasks.$role.Name}else{"Agent Workspace $role"}
    $reference=Get-WorkspaceTaskReference $name $role
    if(-not $selection -and $reference.Exists -and -not $reference.Disabled){throw "Legacy task requires separately reviewed retirement: $name"}
    if($selection -and $reference.Sha256 -cne $selection.Record.Tasks.$role.Sha256 -and -not $reference.Disabled){throw "Owner changed an enabled task; preserved: $name"}
    if($selection -and -not $reference.Exists){throw "Owner removed a task; preserved: $name"}
    $anchors.Add($reference);$disabled[$role]=$reference.Disabled
  }
  $controller=New-WorkspaceRecoveryController -Runtime $cfg.runtime -Scripts $PSScriptRoot
  $definitions=[ordered]@{};$names=[ordered]@{}
  foreach($role in @('manager','web','backup','recovery')){
    $names[$role]="Agent Workspace $role $Generation"
    $xml=New-WorkspaceGenerationXml $role $Generation $Config $controller $pythonw $identity ([bool]$Boot) $disabled[$role]
    $definitions[$role]=Get-WorkspaceCanonicalTaskXml $xml
  }
  New-Item -ItemType Directory -Path $directory|Out-Null
  $parent=if($selection){$selection.Sha256}else{''};$sequence=if($selection){$selection.Sequence+1}else{1}
  Publish-WorkspaceImmutableJson (Join-Path $directory 'request.json') @{Version=1;Generation=$Generation;Config=$Config;Scope=$scope;Parent=$parent;Sequence=$sequence;Tasks=$names;RecoveryController=$controller;LegacyBootstrapSha256=$null}
  try{
    $refs=[ordered]@{};$hashes=[ordered]@{}
    foreach($role in $definitions.Keys){
      # TASK_CREATE (2), never UPDATE/CREATE_OR_UPDATE/Force or rollback XML.
      Register-WorkspaceTaskCreate $names[$role] $definitions[$role] $Credential ([bool]$Boot)
      $xml=Export-ScheduledTask -TaskName $names[$role] -TaskPath '\'
      $registeredXml=[xml](Get-WorkspaceCanonicalTaskXml $xml)
      $expectedXml=[xml]$definitions[$role]
      # Scheduler may export the same duration as PT3M30S instead of PT210S.
      foreach($document in @($registeredXml,$expectedXml)){
        $limitNode=$document.SelectSingleNode("/*[local-name()='Task']/*[local-name()='Settings']/*[local-name()='ExecutionTimeLimit']")
        $limitNode.InnerText=[Xml.XmlConvert]::ToString([Xml.XmlConvert]::ToTimeSpan($limitNode.InnerText))
      }
      if($registeredXml.OuterXml -cne $expectedXml.OuterXml){throw 'Registered definition changed before acknowledgement; preserved'}
      $refs[$role]=Get-WorkspaceTaskReference $names[$role] $role;$hashes[$role]=$refs[$role].Sha256
    }
    foreach($reference in @($anchors)+@($refs.Values)){Assert-WorkspaceTaskReference $reference}
    $current=Get-WorkspaceGeneration $cfg.runtime;$currentParent=if($current){$current.Sha256}else{''}
    if($currentParent -cne $parent){throw 'Selected generation changed; preserved'}
    $record=@{Version=2;Installed=$true;Generation=$Generation;Config=$Config;Scope=$scope;TaskPath='\';TaskNames=$names;Tasks=$refs;Anchors=@($anchors);RecoveryController=$controller;TaskDefinitionShas=$hashes;ColdBootAccepted=$false;InstalledAt=[DateTimeOffset]::UtcNow.ToString('o');LegacyBootstrap=$null;LegacyBootstrapSha256=$null}
    $manifest=Join-Path $directory 'manifest.json';Publish-WorkspaceImmutableJson $manifest $record
    $bindings=Join-Path $root 'bindings';New-Item -ItemType Directory -Path $bindings -Force|Out-Null
    $commit=@{Version=1;Sequence=$sequence;Parent=$parent;Generation=$Generation;ManifestSha256=(Get-FileHash -LiteralPath $manifest -Algorithm SHA256).Hash.ToLowerInvariant()}
    Publish-WorkspaceImmutableJson (Join-Path $bindings ('{0:D8}.json' -f $sequence)) $commit
    foreach($reference in @($anchors)+@($refs.Values)){Assert-WorkspaceTaskReference $reference}
    Publish-WorkspaceImmutableJson (Join-Path $directory 'result.json') @{Selected=$true;Generation=$Generation;TaskMutations=4;OldTasksUnchanged=$true}
    Write-Output ([pscustomobject]@{Installed=$true;AlreadySelected=$false;Generation=$Generation;TaskMutations=4})
  }catch{
    $cause=$_.Exception.Message;$receipt=Join-Path $directory 'unknown.json'
    if(-not(Test-Path -LiteralPath $receipt)){Publish-WorkspaceImmutableJson $receipt @{State='unknown';Generation=$Generation;Error=$cause;ReplayAllowed=$false;OldTasksUnchanged=$true}}
    throw "Installation outcome requires reconciliation; no task was rolled back: $cause"
  }
}finally{$lease.Dispose()}
