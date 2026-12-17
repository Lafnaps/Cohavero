# Workspace-local support; never changes the installed RUN kit or its engines.
function Get-WorkspaceProfileEngine([string]$Profile){
    if($Profile -cmatch '^\.gemini(?:-[A-Za-z0-9_-]+)?$'){return 'gemini'}
    return Get-ProfileEngine $Profile
}
function Get-WorkspaceEngineSettings([hashtable]$Header,[string]$Engine){
    if($Engine -cne 'gemini'){return Get-EngineSettings $Header $Engine}
    $values=@{}
    foreach($key in 'session_id','home_profile','model','extra_args','profile_filter'){
        $field="gemini_$key"
        $values[$key]=if($Header.ContainsKey($field)){$Header[$field]}elseif($Header.engine -ceq 'gemini'){$Header[$key]}else{''}
    }
    if($values.session_id -and $values.session_id -notmatch '^[a-fA-F0-9]{8}(?:-[a-fA-F0-9]{4}){3}-[a-fA-F0-9]{12}$'){throw 'Invalid Gemini session ID in charter'}
    if($values.home_profile -and (Get-WorkspaceProfileEngine $values.home_profile) -cne 'gemini'){throw 'Wrong Gemini home profile'}
    return $values
}
function Resolve-WorkspaceGeminiProfile([hashtable]$Context,[array]$Profiles){
    if(-not $Profiles.Count){throw 'Explicit configured Gemini profiles required'}
    $ids=[Collections.Generic.HashSet[string]]::new([StringComparer]::Ordinal)
    $roots=[Collections.Generic.HashSet[string]]::new([StringComparer]::OrdinalIgnoreCase)
    $selected=$null
    foreach($p in $Profiles){
        if($p.id -cnotmatch '^\.gemini(?:-[A-Za-z0-9_-]+)?$' -or -not $ids.Add($p.id)){throw 'Gemini profile ID missing or ambiguous'}
        if(-not [IO.Path]::IsPathFullyQualified($p.path) -or -not(Test-Path -LiteralPath $p.path -PathType Container)){throw 'Configured Gemini root missing'}
        Assert-EntityMetadataPath $p.path
        $full=[IO.Path]::GetFullPath($p.path).TrimEnd('\','/')
        if(-not $roots.Add($full)){throw 'Gemini profile roots are aliased'}
        if(-not $p.appDataDir -or $p.appDataDir -match '[\\/:<>"|?*]' -or $p.appDataDir -cne $p.appDataDir.TrimEnd(' ','.')){throw 'Explicit Gemini appDataDir required'}
        Assert-EntityMetadataPath (Join-Path $full $p.appDataDir)
        if($p.id -ceq $Context.profile){$selected=@{id=$p.id;path=$full;appDataDir=$p.appDataDir}}
    }
    if(-not $selected){throw 'Gemini profile is not configured'}
    foreach($proof in @($Context.profileBinding,$Context.executionBinding.profileBinding)){
        if($proof -isnot [Collections.IDictionary] -or $proof.Count -ne 3 -or
           $proof.id -cne $selected.id -or $proof.path -cne $selected.path -or $proof.appDataDir -cne $selected.appDataDir){throw 'Gemini profile binding changed'}
    }
    return $selected
}
function Read-WorkspaceGeminiSqlite($Profile,[string]$Session,[string]$Python,[string]$Destination=''){
    if(-not [IO.Path]::IsPathFullyQualified($Python) -or -not(Test-Path -LiteralPath $Python -PathType Leaf)){throw 'Configured Python executable required for SQLite snapshot'}
    $arguments=@((Join-Path $PSScriptRoot 'gemini_sqlite_snapshot.py'),'--root',$Profile.path,'--app-data-dir',$Profile.appDataDir,'--session',$Session)
    if($Destination){$arguments+=@('--destination',$Destination)}
    $output=@(& $Python @arguments 2>&1)
    if($LASTEXITCODE -ne 0){throw "Gemini SQLite read failed: $($output -join [Environment]::NewLine)"}
    try{$result=($output -join [Environment]::NewLine)|ConvertFrom-Json -AsHashtable -ErrorAction Stop}catch{throw 'Gemini SQLite reader returned invalid receipt'}
    if($result.kind -cne 'sqlite' -or $result.sessionId -cne $Session -or $result.integrity -cne 'ok' -or $result.consistency -cne 'sqlite-backup-read-transaction'){throw 'Gemini SQLite receipt mismatch'}
    return $result
}
function Invoke-WorkspaceGeminiPrepare([string]$VaultRoot,[string]$Project,[string]$Entity,[hashtable]$Context,[array]$Profiles,[string]$Python){
    if($Context.engine -cne 'gemini'){throw 'prepare-web currently requires explicit Gemini binding'}
    $spec=Get-EntitySpec $VaultRoot $Project $Entity $Context.entityId
    $binding=Assert-WorkspaceWebBinding $spec $Context $null -GeminiProfiles $Profiles -Python $Python -AllowUnbound
    return @{ContextKind='web';BindingStatus=$binding.Status;ConversationId=$Context.conversationId;EntityId=$Context.entityId;
        Engine='gemini';Profile=$Context.profile;SessionId=$Context.nativeId;ProfileBinding=$binding.ProfileBinding;
        Memory=$spec.Kit;Restore=$spec.Restore;NativeSource=$binding.NativeSource;
        Bootstrap="Entity $($spec.Entity) of project $Project, engine Gemini. Read charter $($spec.Charter), handoff $($spec.Restore), memory $(Join-Path $spec.Kit 'MEMORY.md'), and AGENTS.md in the working directory. Write memory directly in $($spec.Kit). Web checkpoint saves a snapshot through the manager's verified binding; Launcher RunFile is not used."}
}

function Get-WorkspaceGeminiBindSource($Spec,[hashtable]$Context,[string]$ActualNativeId,[array]$Profiles,[string]$Python){
    if($Context.engine -cne 'gemini' -or $ActualNativeId -notmatch '^[a-fA-F0-9]{8}(?:-[a-fA-F0-9]{4}){3}-[a-fA-F0-9]{12}$'){throw 'Exact Gemini ACP native UUID required'}
    if($Context.nativeId -and $Context.nativeId -cne $ActualNativeId){throw 'Gemini native migration is not authorized'}
    $settings=Get-WorkspaceEngineSettings $Spec.Header 'gemini'
    if($settings.session_id -and $settings.session_id -cne $ActualNativeId){throw 'Gemini charter is bound to another native ID'}
    $source=$Spec
    if(-not $Context.nativeId -and $settings.session_id){
        # Lost ACK of this same publication: validate the old empty source tuple,
        # permitting only the exact session/profile fields this operation wrote.
        $old=@($Context.canonicalBinding|ConvertFrom-Json -ErrorAction Stop)
        if($old.Count -ne 4 -or $old[1] -or ($old[2] -and $old[2] -cne $Context.profile) -or $settings.home_profile -cne $Context.profile){throw 'Gemini bind source changed'}
        $source=$Spec.Clone();$source.Header=$Spec.Header.Clone()
        $source.Header.gemini_session_id='';$source.Header.gemini_home_profile=[string]$old[2]
    }
    $binding=Assert-WorkspaceWebBinding $source $Context $null -GeminiProfiles $Profiles -Python $Python -AllowUnbound
    # New ID comes only from the caller's actual ACP response; verify its exact
    # configured SQLite original before publishing any charter field.
    $native=Read-WorkspaceGeminiSqlite $binding.ProfileBinding $ActualNativeId $Python
    return @{Binding=$binding;Native=$native;AlreadyBound=($settings.session_id -ceq $ActualNativeId)}
}
function Invoke-WorkspaceGeminiBind([string]$VaultRoot,[string]$Project,[string]$Entity,[hashtable]$Context,[string]$ActualNativeId,[array]$Profiles,[string]$Python){
    $spec=Get-EntitySpec $VaultRoot $Project $Entity $Context.entityId
    $proof=Get-WorkspaceGeminiBindSource $spec $Context $ActualNativeId $Profiles $Python
    if(-not $proof.AlreadyBound){
        $expected=@{}
        foreach($key in 'entity','entity_id','project','workdir','engine','gemini_session_id','gemini_home_profile','gemini_model','gemini_profile_filter','session_id','home_profile','model','profile_filter'){$expected[$key]=$spec.Header[$key]}
        $fields=@{gemini_session_id=$ActualNativeId;gemini_home_profile=$Context.profile}
        if($spec.Header.engine -ceq 'gemini'){$fields.session_id=$ActualNativeId;$fields.home_profile=$Context.profile}
        Update-EntityHeader $spec.Charter $fields $expected -Precondition {
            $fresh=Get-EntitySpec $VaultRoot $Project $Entity $Context.entityId
            Get-WorkspaceGeminiBindSource $fresh $Context $ActualNativeId $Profiles $Python|Out-Null
        }
    }
    $after=Get-EntitySpec $VaultRoot $Project $Entity $Context.entityId
    $accepted=Get-WorkspaceGeminiBindSource $after $Context $ActualNativeId $Profiles $Python
    $settings=Get-WorkspaceEngineSettings $after.Header 'gemini'
    return @{ContextKind='web';BindingStatus=$(if($proof.AlreadyBound){'AlreadyBound'}else{'Bound'});
        EntityId=$Context.entityId;ConversationId=$Context.conversationId;Engine='gemini';Profile=$Context.profile;
        ProfileBinding=$accepted.Binding.ProfileBinding;SessionId=$ActualNativeId;NativeSource=$accepted.Native;
        CanonicalBinding=(@($after.Workdir,$settings.session_id,$settings.home_profile,$settings.model)|ConvertTo-Json -Compress)}
}
