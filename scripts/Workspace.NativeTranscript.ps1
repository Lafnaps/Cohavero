# Loaded after Entity.Common. Inspection never materializes a native writer.
$script:WorkspaceOriginalNativeTranscript=(Get-Item Function:Get-NativeTranscript).ScriptBlock
function Invoke-WorkspaceCodexFile([string]$ProfileRoot,[string]$Id,[string]$Action='inspect',[string]$Marker='') {
    $node=$script:WorkspaceNativeNode
    # Old RunFiles predate WorkspaceNode. Use only the explicitly selected
    # workspace configuration; never guess an installation or profile root.
    if(-not $node -and $env:AW_CONFIG){
        $configured=Read-EntityJson $env:AW_CONFIG;$node=$configured.node
        if(-not $script:WorkspaceNativeCache){$script:WorkspaceNativeCache=$configured.cache}
    }
    if(-not $node){$command=Get-Command node -ErrorAction SilentlyContinue;if($command){$node=$command.Source}}
    if(-not $node){throw 'CodexNativeNodeMissing'}
    $payload=@{action=$Action;profileRoot=$ProfileRoot;id=$Id;marker=$Marker;cacheRoot=$script:WorkspaceNativeCache}|ConvertTo-Json -Compress
    $start=[Diagnostics.ProcessStartInfo]::new($node)
    $start.UseShellExecute=$false;$start.CreateNoWindow=$true;$start.RedirectStandardInput=$true;$start.RedirectStandardOutput=$true;$start.RedirectStandardError=$true
    $start.ArgumentList.Add((Join-Path $PSScriptRoot 'codex-native-file.mjs'))
    $process=[Diagnostics.Process]::Start($start)
    try {
        $process.StandardInput.Write($payload);$process.StandardInput.Close()
        $out=$process.StandardOutput.ReadToEndAsync();$err=$process.StandardError.ReadToEndAsync();$process.WaitForExit()
        if($process.ExitCode -ne 0){throw $err.GetAwaiter().GetResult()}
        return ($out.GetAwaiter().GetResult()|ConvertFrom-Json -AsHashtable)
    }finally{$process.Dispose()}
}
function Get-NativeTranscript([string]$UserRoot,[string]$Profile,[string]$Slug,[string]$Id) {
    $plain=& $script:WorkspaceOriginalNativeTranscript $UserRoot $Profile $Slug $Id
    if($plain -or -not $Id -or (Get-ProfileEngine $Profile) -ne 'codex'){return $plain}
    $profileRoot=Join-Path $UserRoot $Profile
    # Preserve the ordinary missing-path result. Corrupt/ambiguous archives must
    # still go through the exact selected-profile validator and refuse binding.
    $root=Join-Path $profileRoot 'sessions'
    if(-not(Test-Path -LiteralPath $root)){return $null}
    $archives=@(Get-ChildItem -LiteralPath $root -Recurse -File -Filter "rollout-*-$Id.jsonl.zst")
    if(-not $archives.Count){return $null}
    return (Invoke-WorkspaceCodexFile $profileRoot $Id).path
}
