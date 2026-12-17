# Adapt native identity verification for app-server roots without changing installed RUN.
. (Join-Path $PSScriptRoot 'Workspace.NativeTranscript.ps1')
$script:WorkspaceOriginalCompleteBinding = (Get-Item Function:Complete-EntityBinding).ScriptBlock
function Complete-EntityBinding($Run, [switch]$PassThru) {
    $decision = & $script:WorkspaceOriginalCompleteBinding $Run -PassThru
    if ($Run.WorkspaceVersion -eq 1 -and $decision.Status -in 'Bound','AlreadyBound' -and $Run.Model) {
        $h=Get-EntityHeader $Run.Charter
        $currentSettings=Get-EngineSettings $h $Run.Engine
        if($Run.ContainsKey('WorkspacePreviousModel') -and [string]$currentSettings.model -cne [string]$Run.WorkspacePreviousModel -and [string]$currentSettings.model -cne [string]$Run.Model){throw 'Workspace model changed outside this run; publication remains pending'}
        $engineKey="$($Run.Engine)_model"
        $fields=[ordered]@{}; $fields[$engineKey]=$Run.Model
        if (($h.engine ?? 'claude') -eq $Run.Engine) {$fields.model=$Run.Model}
        $expected=@{}
        foreach($key in @("$($Run.Engine)_session_id","$($Run.Engine)_home_profile",$engineKey,'model','workdir','engine')){$expected[$key]=$h[$key]}
        if($h["$($Run.Engine)_session_id"] -cne $decision.SessionId -or $h["$($Run.Engine)_home_profile"] -cne $Run.Profile){throw 'Workspace model publication lost canonical binding'}
        $verifiedRef = @{ Binding = $null }
        Update-EntityHeader $Run.Charter $fields $expected -Precondition {
            $again=Get-EntityBindingDecision $Run
            if($again.Status -notin 'Verified','AlreadyBound' -or $again.SessionId -cne $decision.SessionId){throw 'Workspace model publication requires current verified binding'}
            $verifiedRef.Binding = $again.VerifiedBinding
        }
        if ($verifiedRef.Binding) {
            $verifiedRef.Binding.Model = [string]$Run.Model
            $decision.VerifiedBinding = $verifiedRef.Binding
        }
    }
    if($PassThru){$decision}
}
function Get-WorkspacePathProbe([string]$FullPath) {
    # Fail-closed component probe: distinguishes confirmed absence ('Missing') from
    # access denied / I/O / ambiguous read failures ('Error').
    try {
        $item = Get-Item -LiteralPath $FullPath -Force -ErrorAction Stop
        if ($null -eq $item) { return @{ State = 'Error'; Reason = 'NullItem' } }
        return @{ State = 'Exists'; Item = $item }
    } catch [System.Management.Automation.ItemNotFoundException], [System.IO.FileNotFoundException], [System.IO.DirectoryNotFoundException] {
        try {
            $parent = Split-Path -Path $FullPath -Parent
            $leaf = Split-Path -Path $FullPath -Leaf
            if (-not $parent -or -not $leaf) { return @{ State = 'Error'; Reason = 'InvalidSplit' } }
            $entries = [IO.Directory]::GetFileSystemEntries($parent)
            foreach ($entry in $entries) {
                if ([IO.Path]::GetFileName($entry).Equals($leaf, [StringComparison]::OrdinalIgnoreCase)) {
                    return @{ State = 'Error'; Reason = 'EntryPresentButUnreadable' }
                }
            }
            return @{ State = 'Missing' }
        } catch {
            return @{ State = 'Error'; Reason = $_.Exception.GetType().Name }
        }
    } catch {
        return @{ State = 'Error'; Reason = $_.Exception.GetType().Name }
    }
}
function Resolve-WorkspacePhysicalPath([string]$PathValue, [int]$Depth = 0) {
    if ($Depth -gt 8 -or -not $PathValue -or -not [IO.Path]::IsPathFullyQualified($PathValue)) { return $null }
    if ($PathValue -match '^\\\\[.?]\\') { return $null }
    if (($PathValue -split '[\\/]') -contains '..') { return $null }
    $full = [IO.Path]::GetFullPath($PathValue).TrimEnd('\', '/')
    $root = [IO.Path]::GetPathRoot($full)
    if (-not $root) { return $null }
    $rest = $full.Substring($root.Length).Trim('\', '/')
    $cur = $root
    if ($rest) {
        foreach ($seg in ($rest -split '[\\/]')) {
            if (-not $seg -or $seg -eq '.' -or $seg -eq '..') { return $null }
            $next = Join-Path $cur $seg
            $probe = Get-WorkspacePathProbe $next
            if ($probe.State -ne 'Exists') { return $null }
            $item = $probe.Item
            if ($item.Attributes -band [IO.FileAttributes]::ReparsePoint) {
                $target = $item.ResolveLinkTarget($true)
                if ($null -eq $target) { return $null }
                $cur = Resolve-WorkspacePhysicalPath $target.FullName ($Depth + 1)
                if (-not $cur) { return $null }
            } else {
                $cur = [IO.Path]::GetFullPath($next).TrimEnd('\', '/')
            }
        }
    } else {
        $cur = $root.TrimEnd('\', '/')
    }
    return $cur
}
function Test-WorkspaceVaultPhysicalBoundary([string]$VaultRoot, [string]$CandidatePath) {
    # Fail-closed physical Vault boundary for migrated already-bound Codex sessions:
    # 1. Resolve VaultRoot physically (including any reparse points along VaultRoot).
    # 2. Walk CandidatePath segment by segment from drive root; reject '..' and device paths.
    # 3. Any existing component that is a reparse point (NTFS junction/symlink/mount) MUST resolve
    #    to an existing physical target; unresolvable/broken reparse points fail closed.
    # 4. Access-denied / I/O / ambiguous component read errors ALWAYS fail closed (never treated as missing).
    # 5. If a tail directory is affirmatively confirmed absent on disk (vanished migrated project directory),
    #    allow ONLY when the deepest existing physical ancestor is VaultRoot or strictly inside
    #    VaultRoot (no escaping junction anywhere in the existing prefix) and remaining tail
    #    segments are plain relative names (depth 1..8).
    # 6. Final physical path MUST lie strictly inside real VaultRoot.
    try {
        if (-not $VaultRoot -or -not $CandidatePath) { return $false }
        if (-not [IO.Path]::IsPathFullyQualified($VaultRoot) -or -not [IO.Path]::IsPathFullyQualified($CandidatePath)) { return $false }
        if ($VaultRoot -match '^\\\\[.?]\\' -or $CandidatePath -match '^\\\\[.?]\\') { return $false }
        if (($CandidatePath -split '[\\/]') -contains '..') { return $false }
        $realVault = Resolve-WorkspacePhysicalPath $VaultRoot
        if (-not $realVault -or -not [IO.Directory]::Exists($realVault)) { return $false }
        $vaultPrefix = $realVault + [IO.Path]::DirectorySeparatorChar
        $isInOrEqualVault = {
            param([string]$p)
            if (-not $p) { return $false }
            return $p.Equals($realVault, [StringComparison]::OrdinalIgnoreCase) -or $p.StartsWith($vaultPrefix, [StringComparison]::OrdinalIgnoreCase)
        }
        $metaFull = [IO.Path]::GetFullPath($CandidatePath).TrimEnd('\', '/')
        $root = [IO.Path]::GetPathRoot($metaFull)
        if (-not $root) { return $false }
        $rest = $metaFull.Substring($root.Length).Trim('\', '/')
        if (-not $rest) { return $false }
        $cur = $root
        $vanishedDepth = 0
        foreach ($seg in ($rest -split '[\\/]')) {
            if (-not $seg -or $seg -eq '.' -or $seg -eq '..' -or $seg -match '[:*?"<>|]') { return $false }
            if ($vanishedDepth -eq 0) {
                $next = Join-Path $cur $seg
                $probe = Get-WorkspacePathProbe $next
                if ($probe.State -eq 'Exists') {
                    $item = $probe.Item
                    if ($item.Attributes -band [IO.FileAttributes]::ReparsePoint) {
                        $target = $item.ResolveLinkTarget($true)
                        if ($null -eq $target) { return $false }
                        $resolved = Resolve-WorkspacePhysicalPath $target.FullName 1
                        if (-not $resolved -or -not [IO.Directory]::Exists($resolved)) { return $false }
                        $cur = $resolved
                    } else {
                        if (-not ($item -is [IO.DirectoryInfo])) { return $false }
                        $cur = [IO.Path]::GetFullPath($next).TrimEnd('\', '/')
                    }
                } elseif ($probe.State -eq 'Missing') {
                    if (-not (& $isInOrEqualVault $cur)) { return $false }
                    $vanishedDepth = 1
                    $cur = Join-Path $cur $seg
                } else {
                    # Access denied, I/O error, or unreadable entry -> fail closed!
                    return $false
                }
            } else {
                $vanishedDepth++
                if ($vanishedDepth -gt 8) { return $false }
                $cur = Join-Path $cur $seg
            }
        }
        return $cur.StartsWith($vaultPrefix, [StringComparison]::OrdinalIgnoreCase) -and $cur.Length -gt $vaultPrefix.Length
    } catch {
        return $false
    }
}
$script:WorkspaceOriginalNativeDecision = (Get-Item Function:Get-EntityNativeDecision).ScriptBlock
function Get-EntityNativeDecision($Run) {
    if ($Run.WorkspaceVersion -ne 1 -or $Run.Engine -ne 'codex') { return & $script:WorkspaceOriginalNativeDecision $Run }
    try {
        if ($Run.WorkspaceNativeId -notmatch '^[0-9a-fA-F]{8}(?:-[0-9a-fA-F]{4}){3}-[0-9a-fA-F]{12}$') { throw 'WorkspaceNativeIdMissing' }
        if ($Run.ExpectedSessionId -and $Run.ExpectedSessionId -cne $Run.WorkspaceNativeId) { throw 'WorkspaceResumeIdMismatch' }
        $nativePath = Get-NativeTranscript $Run.UserRoot $Run.Profile $Run.TranscriptSlug $Run.WorkspaceNativeId
        if (-not $nativePath) { throw 'NativeFileMissing' }
        Assert-EntityMetadataPath $nativePath
        $compressed=$nativePath.EndsWith('.jsonl.zst',[StringComparison]::OrdinalIgnoreCase)
        $reader=$null;$evidence=$null
        if($compressed){
            $evidence=Invoke-WorkspaceCodexFile (Join-Path $Run.UserRoot $Run.Profile) $Run.WorkspaceNativeId 'inspect' $Run.Marker
            if($evidence.path -cne $nativePath -or $evidence.format -cne 'jsonl.zst'){throw 'CodexNativeHistoryChanged'}
        }
        else{$stream=[IO.File]::Open($nativePath,'Open','Read','ReadWrite');$reader=[IO.StreamReader]::new($stream,[Text.Encoding]::UTF8)}
        try {
            $line = if($compressed){$evidence.header|ConvertTo-Json -Depth 20 -Compress}else{$reader.ReadLine()}
            if (-not $line -or $line.Length -gt 1048576) { throw 'RootHeaderMismatchOrUnknown' }
            $row = $line | ConvertFrom-Json -AsHashtable
            $meta = $row.payload
            if ($row.type -ne 'session_meta' -or $meta.id -cne $Run.WorkspaceNativeId -or $meta.source -cnotin 'cli','vscode') { throw 'RootHeaderMismatchOrUnknown' }
            if (-not (Test-EntitySamePath $meta.cwd $Run.Workdir) -and -not (Test-EntitySamePath $meta.cwd $Run.WorkspaceResolvedWorkdir)) {
                $migratedBound = $false
                if ($Run.ExpectedSessionId -and $Run.ExpectedSessionId -ceq $Run.WorkspaceNativeId -and $Run.PreviousSessionId -ceq $Run.ExpectedSessionId -and $meta.id -ceq $Run.ExpectedSessionId -and $Run.Charter -and $Run.VaultRoot -and ($meta.cwd -is [string]) -and $meta.cwd.Trim()) {
                    try {
                        $charterHeader = Get-EntityHeader $Run.Charter
                        $charterCodex = Get-EngineSettings $charterHeader 'codex'
                        if ($charterCodex.session_id -ceq $Run.ExpectedSessionId -and (Test-WorkspaceVaultPhysicalBoundary $Run.VaultRoot $meta.cwd)) {
                            $migratedBound = $true
                        }
                    } catch { $migratedBound = $false }
                }
                if (-not $migratedBound) { throw 'WorkspaceCwdMismatch' }
            }
            foreach ($field in 'forked_from_id','parent_thread_id','parent_session_id') { if ($meta[$field]) { throw 'WorkspaceChildNotRoot' } }
            if ([IO.Path]::GetFileName($nativePath) -notmatch ('^rollout-.+-' + [regex]::Escape($Run.WorkspaceNativeId) + '\.jsonl(?:\.zst)?$')) { throw 'WorkspaceFileIdMismatch' }
            if (-not $Run.ExpectedSessionId) {
                $found = $compressed -and $evidence.markerFound; $chars = 0
                while ($reader -and -not $reader.EndOfStream -and $chars -lt 8388608) {
                    $line = $reader.ReadLine(); $chars += $line.Length
                    try { $event = $line | ConvertFrom-Json -AsHashtable } catch { continue }
                    if ($event.type -eq 'response_item' -and $event.payload.role -eq 'user') {
                        foreach ($part in @($event.payload.content)) { if ($part.text -is [string] -and $part.text.Contains($Run.Marker)) { $found=$true } }
                    }
                    if ($event.type -eq 'event_msg' -and $event.payload.type -eq 'user_message' -and $event.payload.message -is [string] -and $event.payload.message.Contains($Run.Marker)) { $found=$true }
                    if ($found) { break }
                }
                if (-not $found) { throw 'WorkspaceLaunchMarkerMissing' }
            }
        } finally { if($reader){$reader.Dispose()} }
        return New-EntityBindingDecision $Run 'Verified' 'WorkspaceNativeRoot' @{Id=$Run.WorkspaceNativeId;Path=$nativePath;Source='WorkspaceNativeRoot'}
    } catch {
        $reason=$_.Exception.Message
        if($reason -match '^(CodexNative[A-Za-z]+):'){$reason=$Matches[1]}
        if ($reason -notmatch '^[A-Za-z]{3,80}$') { $reason='WorkspaceEvidenceUnreadable' }
        return New-EntityBindingDecision $Run 'Pending' $reason
    }
}
