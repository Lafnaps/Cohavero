#requires -Version 7.0
[CmdletBinding()]
param(
    [Parameter(Mandatory)][string]$InstanceRoot,
    [ValidatePattern('^[A-Za-z][A-Za-z0-9_.-]*$')][string]$ProjectName='Starter',
    [string]$UserRoot=[Environment]::GetFolderPath('UserProfile'),
    [string]$Node='node',
    [string]$Python='python',
    [string]$Codex='codex',
    [string]$Claude='claude',
    [string]$Gemini='agy',
    [ValidateRange(1024,65535)][int]$Port=47830,
    [ValidateRange(1024,65535)][int]$ManagerPort=47831,
    [string]$LocalHostId=[Environment]::MachineName,
    [string]$LocalHostLabel=[Environment]::MachineName
)
$ErrorActionPreference='Stop'

function Resolve-NodeTool([string]$Value){
    $cmd=Get-Command $Value -CommandType Application -ErrorAction SilentlyContinue|Select-Object -First 1
    if($cmd){return $cmd.Source}
    if([IO.Path]::IsPathFullyQualified($Value) -and (Test-Path -LiteralPath $Value -PathType Leaf)){return [IO.Path]::GetFullPath($Value)}
    throw "Required executable not found: $Value. Supply its path explicitly."
}

$nodePath=Resolve-NodeTool $Node
$pwshPath=(Get-Process -Id $PID).Path
$initScript=Join-Path $PSScriptRoot 'init-instance.mjs'
$argsList=@(
    $initScript,
    '--dir', $InstanceRoot,
    '--project', $ProjectName,
    '--user-root', $UserRoot,
    '--node', $nodePath,
    '--python', $Python,
    '--powershell', $pwshPath,
    '--codex', $Codex,
    '--claude', $Claude,
    '--gemini', $Gemini,
    '--port', [string]$Port,
    '--manager-port', [string]$ManagerPort,
    '--local-host-id', $LocalHostId,
    '--local-host-label', $LocalHostLabel,
    '--json'
)
& $nodePath @argsList
if($LASTEXITCODE -ne 0){exit $LASTEXITCODE}
