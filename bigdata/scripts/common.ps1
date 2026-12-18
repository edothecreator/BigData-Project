# Shared helpers for the Big Data scripts (dot-sourced). Works on PowerShell 5.1 and 7.
# Hide Invoke-WebRequest progress bars.
$ProgressPreference = 'SilentlyContinue'
$script:BigDataRoot = Split-Path -Parent $PSScriptRoot
$script:RepoRoot = Split-Path -Parent $script:BigDataRoot
$script:ComposeFile = Join-Path $script:BigDataRoot 'compose.bigdata.yaml'

function Invoke-Compose {
    # Runs docker compose for the Big Data stack; returns the exit code.
    # Out-Host keeps docker's output out of the return value.
    & docker compose -f $script:ComposeFile @args | Out-Host
    return $LASTEXITCODE
}

function Test-DockerRunning {
    $null = & docker info 2>&1
    return ($LASTEXITCODE -eq 0)
}

function Test-ContainerRunning([string]$Name) {
    $out = & docker inspect --format '{{.State.Running}}' $Name 2>$null
    return ($LASTEXITCODE -eq 0 -and "$out".Trim() -eq 'true')
}