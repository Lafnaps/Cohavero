# Exact web checkpoint; Entity.Common/Workspace.Binding are loaded by the caller.
function Assert-WorkspaceWebBinding($Spec, [hashtable]$Context, $Machine, [array]$GeminiProfiles, [string]$Python, [switch]$AllowUnbound) {
    $uuid='^[0-9a-fA-F]{8}(?:-[0-9a-fA-F]{4}){3}-[0-9a-fA-F]{12}$'
    if(($Context.version -ne 1 -and $Context.version -ne 2) -or $Context.kind -cne 'workspace-web-save' -or $Context.RunFile -or $Context.RunId){throw 'Invalid web save context; use verified web binding, not a launcher record'}
    if($Context.project -cne $Spec.Project -or $Spec.Header.project -cne $Spec.Project -or $Spec.Header.entity -cne $Spec.Entity){throw 'Web save project/entity mismatch'}
    if($Context.version -eq 1 -and $Context.entity -cne $Spec.Entity){throw 'Web save project/entity mismatch'}
    foreach($key in 'conversationId','entityId'){if($Context[$key] -notmatch $uuid){throw "Web save requires exact $key"}}
    $unbound=$AllowUnbound -and $Context.engine -ceq 'gemini' -and $null -eq $Context.nativeId
    if(-not $unbound -and $Context.nativeId -notmatch $uuid){throw 'Web save requires exact nativeId'}
    if($Context.entityId -cne $Spec.Header.entity_id){throw 'Web save entity identity changed'}
    if($Context.engine -cnotin 'codex','claude','gemini' -or (Get-WorkspaceProfileEngine $Context.profile) -cne $Context.engine){throw 'Web save engine/profile mismatch'}
    $execution=$Context.executionBinding
    if($execution -isnot [Collections.IDictionary] -or $execution.nativeSessionId -cne $Context.nativeId -or
       $execution.engine -cne $Context.engine -or $execution.profile -cne $Context.profile -or $execution.executionHostId){throw 'Web execution binding mismatch or remote binding'}
    $settings=Get-WorkspaceEngineSettings $Spec.Header $Context.engine
    try{$expected=@($Context.canonicalBinding|ConvertFrom-Json -ErrorAction Stop)}catch{throw 'Invalid web canonical binding'}
    $actual=@($Spec.Workdir,$settings.session_id,$settings.home_profile,$settings.model)
    if($expected.Count -ne 4){throw 'Invalid web canonical binding'}
    for($i=0;$i -lt 4;$i++){if([string]$expected[$i] -cne [string]$actual[$i]){throw 'Web canonical binding changed; reopen the current entity'}}
    if([string]$settings.session_id -cne [string]$Context.nativeId){throw 'Web native identity differs from charter'}
    if($settings.profile_filter -and $Context.profile -notlike $settings.profile_filter){throw 'Web profile is excluded by entity charter'}
    if(-not [IO.Path]::IsPathFullyQualified($Context.resolvedWorkdir)){throw 'Verified web workdir is required'}
    if($Context.engine -ceq 'gemini'){
        if($settings.home_profile -and $settings.home_profile -cne $Context.profile){throw 'Gemini profile migration is not verified'}
        $profile=Resolve-WorkspaceGeminiProfile $Context $GeminiProfiles
        $source=if($unbound){$null}else{Read-WorkspaceGeminiSqlite $profile $Context.nativeId $Python}
        return @{Status=$(if($unbound){'Prepared'}else{'AlreadyBound'});Reason='ExactWebNativeBinding';SessionId=$Context.nativeId;
            ConversationId=$Context.conversationId;EntityId=$Context.entityId;Profile=$Context.profile;ProfileBinding=$profile;NativeSource=$source}
    }
    # The historical charter home_profile can differ after a verified account
    # transfer. Read the exact execution profile; never fall back to that field.
    $native=@{WorkspaceVersion=1;Engine=$Context.engine;Profile=$Context.profile;UserRoot=$Machine.UserRoot;
        Workdir=$Spec.Workdir;WorkspaceResolvedWorkdir=$Context.resolvedWorkdir;TranscriptSlug=$Spec.TranscriptSlug;
        ExpectedSessionId=$Context.nativeId;PreviousSessionId=$Context.nativeId;WorkspaceNativeId=$Context.nativeId;
        Charter=$Spec.Charter;Entity=$Spec.Entity}
    $decision=Get-EntityNativeDecision $native
    if($decision.Status -ne 'Verified' -or $decision.SessionId -cne $Context.nativeId){throw "Web native verification failed: $($decision.Reason)"}
    if($Context.engine -eq 'claude'){
        Assert-EntityMetadataPath $decision.Path
        $stream=[IO.File]::Open($decision.Path,'Open','Read','ReadWrite');$reader=[IO.StreamReader]::new($stream,[Text.Encoding]::UTF8)
        try{
            $found=$false;$chars=0;$lines=0
            while(-not $reader.EndOfStream -and $chars -lt 8388608 -and $lines -lt 256){
                $line=$reader.ReadLine();$chars+=$line.Length;$lines++
                if($line.Length -gt 1048576){throw 'Web Claude root metadata is too large'}
                try{$row=$line|ConvertFrom-Json -AsHashtable -ErrorAction Stop}catch{throw 'Web Claude native metadata is unreadable'}
                if(-not $row.sessionId -or -not $row.cwd){continue}
                if($row.sessionId -cne $Context.nativeId -or $row.isSidechain -or
                    (-not(Test-EntitySamePath $row.cwd $Spec.Workdir) -and -not(Test-EntitySamePath $row.cwd $Context.resolvedWorkdir))){throw 'Web Claude root identity mismatch'}
                $found=$true;break
            }
            if(-not $found){throw 'Web Claude root identity is unproven'}
        }finally{$reader.Dispose()}
    }
    return @{Status='AlreadyBound';Reason='ExactWebNativeBinding';SessionId=$decision.SessionId;Path=$decision.Path;
        ConversationId=$Context.conversationId;EntityId=$Context.entityId;Profile=$Context.profile}
}

function Get-WorkspaceWebMemoryChanges($Spec,[hashtable]$Context,[string]$ProfileMemory) {
    if(-not(Test-Path -LiteralPath $ProfileMemory -PathType Container)){throw 'Web profile memory is missing'}
    $ours=Get-MemoryHashes $ProfileMemory;$theirs=Get-MemoryHashes $Spec.Kit
    $changes=@();$conflicts=@();$legacy=-not $Context.ContainsKey('memoryBaseline')
    if($legacy){
        foreach($name in $ours.Keys){
            if(-not $theirs.ContainsKey($name)){$changes+=$name}
            elseif($theirs[$name] -ne $ours[$name]){$conflicts+=$name}
        }
    }else{
        $base=$Context.memoryBaseline
        if($base -isnot [Collections.IDictionary]){throw 'Invalid web memory baseline'}
        foreach($name in $base.Keys){
            if([IO.Path]::IsPathRooted($name) -or $name -match '(^|[\\/])\.\.([\\/]|$)|:' -or $base[$name] -notmatch '^[a-fA-F0-9]{64}$'){throw 'Invalid web memory baseline member'}
        }
        foreach($name in @(@($base.Keys)+@($ours.Keys)|Sort-Object -Unique)){
            if($ours[$name] -eq $base[$name]){continue}
            if($theirs[$name] -ne $base[$name] -and $theirs[$name] -ne $ours[$name]){$conflicts+=$name}else{$changes+=$name}
        }
    }
    return @{Changes=$changes;Conflicts=$conflicts;Baseline=$ours;VaultHashes=$theirs;Legacy=$legacy}
}

function Get-WorkspaceMemoryVersion($Hashes){
    $ordered=[ordered]@{};foreach($name in @($Hashes.Keys|Sort-Object)){$ordered[$name]=$Hashes[$name]}
    return ($ordered|ConvertTo-Json -Compress)
}

function Invoke-WorkspaceWebSave([string]$VaultRoot,[string]$Project,[string]$Entity,[hashtable]$Context,[string]$KitRoot,[switch]$VerifyOnly,[array]$GeminiProfiles,[string]$Python) {
    $ctxEntityId = if($Context -and $Context.entityId){ [string]$Context.entityId } else { '' }
    $spec=Get-EntitySpec $VaultRoot $Project $Entity $ctxEntityId;$machine=if($Context.engine -ceq 'gemini'){$null}else{Get-EntityMachine $KitRoot ''}
    $charterLease=$null;$memoryLease=$null
    try{
        if(-not $VerifyOnly){$charterLease=Enter-EntityLock "$($spec.Charter).run-lock"}
        # Re-read under the existing shared charter/memory locks before mutation.
        $spec=Get-EntitySpec $VaultRoot $Project $spec.Entity $ctxEntityId
        if(-not $VerifyOnly){$memoryLease=Enter-EntityLock "$($spec.Kit).run-lock"}
        $binding=Assert-WorkspaceWebBinding $spec $Context $machine -GeminiProfiles $GeminiProfiles -Python $Python
        $profileMemory='';$memory=$null
        if($Context.engine -eq 'claude'){
            $profileMemory=Join-Path $machine.UserRoot "$($Context.profile)\projects\$($spec.MemorySlug)\memory"
            $memory=Get-WorkspaceWebMemoryChanges $spec $Context $profileMemory
        }
        if($VerifyOnly){
            if($memory -and $memory.Conflicts.Count){throw "Memory conflict; neither version changed. Files: $($memory.Conflicts -join ', ')"}
            return $binding
        }
        $geminiHashes=if($Context.engine -ceq 'gemini'){Get-WorkspaceMemoryVersion (Get-MemoryHashes $spec.Kit)}else{$null}
        $snapshot=New-EntitySnapshot $spec $Context.profile 'web-save' $profileMemory
        $nativeSource=$null
        if($Context.engine -ceq 'gemini'){
            $nativeSource=Read-WorkspaceGeminiSqlite $binding.ProfileBinding $Context.nativeId $Python (Join-Path $snapshot "native/$($Context.nativeId).db")
            if($geminiHashes -cne (Get-WorkspaceMemoryVersion (Get-MemoryHashes $spec.Kit)) -or
               $geminiHashes -cne (Get-WorkspaceMemoryVersion (Get-MemoryHashes (Join-Path $snapshot 'kit')))){throw "Memory changed during web snapshot; checkpoint not accepted. Snapshot: $snapshot"}
        }
        if($memory){
            if($memory.Conflicts.Count){throw "Memory conflict; neither version changed. Files: $($memory.Conflicts -join ', '). Snapshot: $snapshot"}
            # Detect edits made by writers that do not participate in the memory lock.
            $again=Get-WorkspaceWebMemoryChanges $spec $Context $profileMemory
            if((Get-WorkspaceMemoryVersion $memory.Baseline) -cne (Get-WorkspaceMemoryVersion $again.Baseline) -or
               (Get-WorkspaceMemoryVersion $memory.VaultHashes) -cne (Get-WorkspaceMemoryVersion $again.VaultHashes)){throw "Memory changed during web snapshot; no merge performed. Snapshot: $snapshot"}
            foreach($name in $memory.Changes){
                if($memory.Baseline.ContainsKey($name)){
                    $dest=Join-Path $spec.Kit $name;[IO.Directory]::CreateDirectory([IO.Path]::GetDirectoryName($dest))|Out-Null
                    Copy-Item -LiteralPath (Join-Path $profileMemory $name) -Destination $dest -Force
                }else{Remove-EntityMemoryFile $spec.Kit $name}
            }
        }
        $receipt=@{BindingStatus=$binding.Status;ContextKind='web';Entity=$Entity;Project=$Project;EntityId=$Context.entityId;
            ConversationId=$Context.conversationId;Engine=$Context.engine;Profile=$Context.profile;SessionId=$Context.nativeId;
            SavedUtc=[DateTimeOffset]::UtcNow.ToString('o');Memory=$spec.Kit;Restore=$spec.Restore;Snapshot=$snapshot;WorkspaceVersion=1}
        if($memory){$receipt.MemoryBaseline=$memory.Baseline;$receipt.LegacyMemory=$memory.Legacy}
        if($nativeSource){$receipt.ProfileBinding=$binding.ProfileBinding;$receipt.NativeSource=$nativeSource}
        elseif($binding.Path){$receipt.NativeSource=@{Path=$binding.Path;Format=$(if($binding.Path.EndsWith('.jsonl.zst')){'jsonl.zst'}else{'jsonl'})}}
        Write-EntityJson (Join-Path $snapshot 'checkpoint.json') $receipt
        return $receipt
    }finally{if($memoryLease){$memoryLease.Dispose()};if($charterLease){$charterLease.Dispose()}}
}
