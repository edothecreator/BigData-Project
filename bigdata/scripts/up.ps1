<#
.SYNOPSIS
  Starts the ReviewScope Hadoop + HBase stack and waits until it is healthy.
#>
[CmdletBinding()]
param(
    [int]$TimeoutSeconds = 600
)
# Continue: on PowerShell 5.1 native stderr output must not abort the script. Exit codes are checked explicitly.
$ErrorActionPreference = 'Continue'
. (Join-Path $PSScriptRoot 'common.ps1')

if (-not (Test-DockerRunning)) {
    Write-Error 'Docker is not running. Start Docker Desktop and try again.'
    exit 1
}

$watch = [Diagnostics.Stopwatch]::StartNew()
Write-Host 'Starting the Big Data stack (the first run builds the images and takes several minutes)...'
if ((Invoke-Compose up -d --build) -ne 0) {
    Write-Error 'docker compose up failed.'
    exit 1
}

$services = 'rs-namenode', 'rs-datanode', 'rs-resourcemanager', 'rs-nodemanager', 'rs-hbase'
$deadline = (Get-Date).AddSeconds($TimeoutSeconds)
Write-Host 'Waiting for containers to become healthy...'
while ($true) {
    $pending = @()
    foreach ($name in $services) {
        $state = (& docker inspect --format '{{.State.Status}}/{{if .State.Health}}{{.State.Health.Status}}{{end}}' $name 2>$null)
        if ("$state".Trim() -ne 'running/healthy') { $pending += "$name ($("$state".Trim()))" }
    }
    if ($pending.Count -eq 0) { break }
    if ((Get-Date) -gt $deadline) {
        Write-Error "Timed out after $TimeoutSeconds s. Not healthy: $($pending -join ', '). Check: docker logs <container>"
        exit 1
    }
    Start-Sleep -Seconds 5
}

# HDFS out of safe mode, YARN has 1 node, HBase REST answers and can list tables (hbase:meta online).
while ($true) {
    $safe = (& docker exec rs-namenode hdfs dfsadmin -safemode get 2>&1 | Out-String).Trim()
    if ($safe -match 'Safe mode is OFF') { break }
    if ((Get-Date) -gt $deadline) { Write-Error "HDFS is still in safe mode: $safe"; exit 1 }
    Start-Sleep -Seconds 3
}
while ($true) {
    $nodes = (& docker exec rs-resourcemanager yarn node -list 2>&1 | Out-String)
    if ($nodes -match 'Total Nodes:1') { break }
    if ((Get-Date) -gt $deadline) { Write-Error 'YARN has no registered NodeManager.'; exit 1 }
    Start-Sleep -Seconds 3
}
while ($true) {
    try {
        $null = Invoke-WebRequest -UseBasicParsing -Uri 'http://127.0.0.1:8085/version/cluster' -TimeoutSec 5 -ErrorAction Stop
        $null = Invoke-WebRequest -UseBasicParsing -Uri 'http://127.0.0.1:8085/' -Headers @{ Accept = 'application/json' } -TimeoutSec 30 -ErrorAction Stop
        break
    } catch {
        if ((Get-Date) -gt $deadline) { Write-Error 'HBase REST did not answer on http://127.0.0.1:8085.'; exit 1 }
        Start-Sleep -Seconds 3
    }
}

$watch.Stop()
Write-Host ''
Write-Host ("Big Data stack is healthy after {0:N0} s." -f $watch.Elapsed.TotalSeconds) -ForegroundColor Green
Write-Host '  HDFS NameNode UI      http://127.0.0.1:9870'
Write-Host '  YARN ResourceManager  http://127.0.0.1:8088'
Write-Host '  HBase Master UI       http://127.0.0.1:16010'
Write-Host '  HBase REST gateway    http://127.0.0.1:8085'
Write-Host '  HDFS RPC              hdfs://127.0.0.1:9000'
Write-Host 'Next: bigdata/scripts/health.ps1, then bigdata/scripts/run-pipeline.ps1'
exit 0