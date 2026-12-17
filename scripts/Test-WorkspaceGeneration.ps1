# Read-only gate. A stale scheduled task cannot activate itself or replay installation.
param([Parameter(Mandatory)][string]$Config,[Parameter(Mandatory)][string]$Generation,[Parameter(Mandatory)][string]$Role)
$ErrorActionPreference='Stop'
try{
  . (Join-Path $PSScriptRoot 'Workspace.Generations.ps1')
  $cfg=Get-Content -LiteralPath $Config -Raw -Encoding utf8|ConvertFrom-Json
  if($env:AW_TEST_SCHEDULER_ADAPTER){
    if($cfg.testMode -ne $true){throw 'Synthetic Scheduler adapter requires a private config'}
    . $env:AW_TEST_SCHEDULER_ADAPTER
  }
  $selection=Get-WorkspaceGeneration $cfg.runtime
  Assert-WorkspaceGenerationRole $selection $Generation $Role
  $record=$selection.Record
  if($record.Config -ine [IO.Path]::GetFullPath($Config) -or $record.RecoveryController -ine $PSScriptRoot){throw 'Selected config/controller differs'}
  $manifestFile=Join-Path $PSScriptRoot 'controller.json'
  if((Get-WorkspaceFileSha $manifestFile) -cne (Split-Path $PSScriptRoot -Leaf)){throw 'Controller seal differs'}
  $manifest=Read-WorkspaceSmallJson $manifestFile
  foreach($item in $manifest.files.PSObject.Properties){if((Get-WorkspaceFileSha (Join-Path $PSScriptRoot $item.Name)) -cne $item.Value){throw 'Controller file changed'}}
  @{Allowed=$true;Generation=$Generation;Role=$Role;SourceScripts=$manifest.sourceScripts}|ConvertTo-Json -Compress
}catch{@{Allowed=$false;Reason=$_.Exception.Message}|ConvertTo-Json -Compress;exit 3}
