#requires -Version 7.0
[CmdletBinding(DefaultParameterSetName='Run')]
param(
    [Parameter(Mandatory)][string]$Entity,[Parameter(Mandatory)][string]$Project,[Parameter(Mandatory)][string]$VaultRoot,
    [Parameter(Mandatory,ParameterSetName='Run')][string]$RunFile,
    [Parameter(Mandatory,ParameterSetName='Web')][hashtable]$WebBinding,
    [Parameter(Mandatory,ParameterSetName='WebFile')][string]$WebContextFile,
    [Parameter(Mandatory,ParameterSetName='WebFile')][ValidatePattern('^[a-fA-F0-9]{64}$')][string]$ExpectedContextSha256,
    [array]$GeminiProfiles,[string]$Python,[string]$Node,[string]$CacheRoot,[string]$UserRoot,
    [switch]$VerifyOnly)
$ErrorActionPreference='Stop'
$script:WorkspaceNativeNode=$Node;$script:WorkspaceNativeCache=$CacheRoot
$kit=$PSScriptRoot
$script:WorkspaceUserRoot=$UserRoot
. (Join-Path $PSScriptRoot 'Entity.Common.ps1')
. (Join-Path $PSScriptRoot 'Workspace.Binding.ps1')
if($PSCmdlet.ParameterSetName -ne 'Run'){
    . (Join-Path $PSScriptRoot 'Workspace.WebSave.ps1')
    . (Join-Path $PSScriptRoot 'Workspace.Gemini.ps1')
    if($PSCmdlet.ParameterSetName -eq 'WebFile'){
        Assert-EntityMetadataPath $WebContextFile
        $bytes=[IO.File]::ReadAllBytes($WebContextFile)
        if([Convert]::ToHexString([Security.Cryptography.SHA256]::HashData($bytes)) -ine $ExpectedContextSha256){throw 'Web context changed; obtain the current verified binding'}
        $WebBinding=[Text.Encoding]::UTF8.GetString($bytes).TrimStart([char]0xFEFF)|ConvertFrom-Json -AsHashtable
    }
    Invoke-WorkspaceWebSave $VaultRoot $Project $Entity $WebBinding $kit -VerifyOnly:$VerifyOnly -GeminiProfiles $GeminiProfiles -Python $Python
    return
}
$run=Read-EntityJson $RunFile
$runEntityId = if($run.EntityId){ [string]$run.EntityId } else { '' }
$spec=Get-EntitySpec $VaultRoot $Project $Entity $runEntityId
if(-not $script:WorkspaceNativeNode){$script:WorkspaceNativeNode=$run.WorkspaceNode}
if(-not $script:WorkspaceNativeCache){$script:WorkspaceNativeCache=$run.WorkspaceCacheRoot}
$renamedById = $runEntityId -and $spec.Header.entity_id -and $runEntityId.Equals([string]$spec.Header.entity_id, [StringComparison]::OrdinalIgnoreCase) -and ($run.Project -ceq $Project)
$renamedByPrev = (-not $renamedById) -and ($run.Project -ceq $Project) -and $spec.PreviousCharters -and ($spec.PreviousCharters -contains $run.Charter) -and ($spec.PreviousEntities -contains $run.Entity)
if($run.WorkspaceVersion -ne 1 -or ($run.Project -cne $Project) -or (-not $renamedById -and -not $renamedByPrev -and ($run.Charter -ne $spec.Charter -or $run.Entity -cne $Entity))){throw 'Workspace save context mismatch'}
if(($renamedById -or $renamedByPrev) -and ($run.Charter -ne $spec.Charter -or $run.Entity -cne $spec.Entity)){
    $run.Charter = $spec.Charter
    $run.Entity = $spec.Entity
    if ($spec.EntityId) { $run.EntityId = $spec.EntityId }
}
$binding=Get-EntityBindingDecision $run
if($VerifyOnly){$binding;return}
if($binding.Status -eq 'Pending'){throw "Save remains pending: $($binding.Reason)"}
if($run.Engine -eq 'claude'){$sync=Sync-EntityMemory $spec $run;$snapshot=$sync.Snapshot}else{$snapshot=New-EntitySnapshot $spec $run.Profile 'save'}
$binding=Complete-EntityBinding $run -PassThru
if($binding.Status -eq 'Pending'){throw "Binding pending after snapshot: $($binding.Reason)"}
$run.LastSavedUtc=[DateTimeOffset]::UtcNow.ToString('o');$run.LastSnapshot=$snapshot
Write-EntityJson $run.RunFile $run
$receipt=@{BindingStatus=$binding.Status;Entity=$Entity;Project=$Project;Engine=$run.Engine;Profile=$run.Profile;SessionId=$run.SessionId;SavedUtc=$run.LastSavedUtc;Memory=$spec.Kit;Restore=$spec.Restore;Snapshot=$snapshot;WorkspaceVersion=1}
if($binding.Path){$receipt.NativeSource=@{Path=$binding.Path;Format=$(if($binding.Path.EndsWith('.jsonl.zst')){'jsonl.zst'}else{'jsonl'})}}
Write-EntityJson (Join-Path $snapshot 'checkpoint.json') $receipt
$receipt
