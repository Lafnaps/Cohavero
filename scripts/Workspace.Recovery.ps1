$script:WorkspaceRecoveryControllerFiles=@('Recover-WorkspaceServices.ps1','Workspace.Files.ps1','maintenance_recovery.py','maintenance_recovery_validation.py','recovery_process.py','guarded_publication.py','guardian.py','supervision.py','Workspace.Generations.ps1','Test-WorkspaceGeneration.ps1','scheduled_entry.py')

function New-WorkspaceRecoveryController($Runtime,$Scripts) {
  # Immutable controller published completely before any task registration.
  $files=$script:WorkspaceRecoveryControllerFiles
  $manifest=[ordered]@{version=1;sourceScripts=[IO.Path]::GetFullPath($Scripts);files=[ordered]@{}}
  foreach($file in $files){$manifest.files[$file]=(Get-FileHash -LiteralPath (Join-Path $Scripts $file) -Algorithm SHA256).Hash.ToLowerInvariant()}
  $json=$manifest|ConvertTo-Json -Depth 8 -Compress
  $hash=[Convert]::ToHexString([Security.Cryptography.SHA256]::HashData([Text.Encoding]::UTF8.GetBytes($json))).ToLowerInvariant()
  $directory=Join-Path ([IO.Path]::GetFullPath($Runtime)) "recovery-controllers\$hash"
  New-Item -ItemType Directory -Path $directory -Force|Out-Null
  foreach($file in $files){
    $target=Join-Path $directory $file
    if(-not [IO.File]::Exists($target)){Write-WorkspaceBytes -Path $target -Bytes ([IO.File]::ReadAllBytes((Join-Path $Scripts $file))) -CreateNew}
    if((Get-FileHash -LiteralPath $target -Algorithm SHA256).Hash.ToLowerInvariant() -cne $manifest.files[$file]){throw 'Recovery controller copy differs; preserved'}
  }
  $target=Join-Path $directory 'controller.json'
  if(-not [IO.File]::Exists($target)){Write-WorkspaceBytes -Path $target -Bytes ([Text.Encoding]::UTF8.GetBytes($json)) -CreateNew}
  if([IO.File]::ReadAllText($target) -cne $json){throw 'Recovery controller manifest differs; preserved'}
  return $directory
}

function Assert-WorkspaceRecoveryReady($Config,$Plan) {
  $cfg=Get-Content -LiteralPath $Config -Raw -Encoding utf8|ConvertFrom-Json
  . (Join-Path $PSScriptRoot 'Workspace.Generations.ps1')
  $selection=Get-WorkspaceGeneration $cfg.runtime
  if($selection){
    if($selection.Record.RecoveryController -ine $Plan.controller.path){throw 'Selected recovery controller differs from the plan'}
    foreach($role in @($Plan.roles.PSObject.Properties.Name)+@('recovery')){Assert-WorkspaceGenerationRole $selection $selection.Record.Generation $role}
    return
  }
  # Actual process fixtures have their own synthetic Scheduler adapter.
  if($cfg.testMode -eq $true){return}
  $record=Get-Content -LiteralPath (Join-Path $cfg.runtime 'installation.json') -Raw -Encoding utf8|ConvertFrom-Json
  if(-not $record.Installed -or $record.RecoveryController -ine $Plan.controller.path){throw 'Recovery installation is incomplete or does not match this plan; maintenance was not started'}
  $identity=[Security.Principal.WindowsIdentity]::GetCurrent()
  $owners=@($identity.Name,$identity.User.Value,$env:USERNAME,"$env:COMPUTERNAME\$env:USERNAME")
  foreach($role in @($Plan.roles.PSObject.Properties.Name)+@('recovery')){
    $task=Get-ScheduledTask -TaskName "Agent Workspace $role" -TaskPath '\' -ErrorAction Stop
    if($task.State -notin @('Ready','Running') -or $task.Principal.UserId -notin $owners){throw 'Recovery task is disabled, changed or unavailable; maintenance was not started'}
    $xml=Export-ScheduledTask -TaskName "Agent Workspace $role" -TaskPath '\'
    $sha=[Convert]::ToHexString([Security.Cryptography.SHA256]::HashData([Text.Encoding]::UTF8.GetBytes($xml))).ToLowerInvariant()
    if($sha -cne $record.TaskDefinitionShas.$role){throw 'Scheduled recovery definition changed; maintenance was not started'}
  }
}

function Assert-WorkspaceRecoveryController($Plan) {
  $cfg=Get-Content -LiteralPath $Plan.config -Raw -Encoding utf8|ConvertFrom-Json
  $directory=[IO.Path]::GetFullPath($Plan.controller.path)
  $root=Join-Path ([IO.Path]::GetFullPath($cfg.runtime)) 'recovery-controllers'
  if((Split-Path $directory -Parent) -ine $root -or (Split-Path $directory -Leaf) -cne $Plan.controller.sha256){throw 'Invalid recovery controller boundary'}
  $manifestFile=Join-Path $directory 'controller.json'
  if((Get-FileHash -LiteralPath $manifestFile -Algorithm SHA256).Hash.ToLowerInvariant() -cne $Plan.controller.sha256){throw 'Recovery controller seal changed'}
  $manifest=Get-Content -LiteralPath $manifestFile -Raw -Encoding utf8|ConvertFrom-Json
  $names=$script:WorkspaceRecoveryControllerFiles
  if($manifest.version -ne 1 -or @($manifest.files.PSObject.Properties).Count -ne $names.Count){throw 'Incomplete recovery controller'}
  foreach($name in $names){
    if((Get-FileHash -LiteralPath (Join-Path $directory $name) -Algorithm SHA256).Hash.ToLowerInvariant() -cne $manifest.files.$name){throw 'Recovery controller file changed'}
  }
  return $directory
}
