<#
.SYNOPSIS
  Prints a PASS/FAIL table for the Big Data stack. Exits 1 if anything fails.
#>
[CmdletBinding()]
param()
$ErrorActionPreference = 'Continue'
. (Join-Path $PSScriptRoot 'common.ps1')

if (-not (Test-DockerRunning)) {
    Write-Host 'FAIL  Docker is not running. Start Docker Desktop.' -ForegroundColor Red
    exit 1
}

$results = New-Object System.Collections.ArrayList
function Add-Check([string]$Name, [scriptblock]$Test) {
    $ok = $false; $detail = ''
    try {
        $detail = "$(& $Test)".Trim()
        $ok = $true
    } catch {
        $detail = $_.Exception.Message
    }
    if ($detail.Length -gt 90) { $detail = $detail.Substring(0, 90) + '...' }
    [void]$results.Add([pscustomobject]@{ Check = $Name; Status = $(if ($ok) { 'PASS' } else { 'FAIL' }); Detail = $detail })
}
function Invoke-InContainer([string]$Container, [string[]]$Command) {
    if (-not (Test-ContainerRunning $Container)) { throw "$Container is not running" }
    $out = & docker exec $Container @Command 2>&1 | Out-String
    if ($LASTEXITCODE -ne 0) { throw "exit $LASTEXITCODE : $($out.Trim())" }
    return $out
}

Add-Check 'HDFS (NameNode, safe mode off, 1 live DataNode)' {
    $safe = Invoke-InContainer 'rs-namenode' @('hdfs', 'dfsadmin', '-safemode', 'get')
    if ($safe -notmatch 'OFF') { throw "safe mode: $($safe.Trim())" }
    $report = Invoke-InContainer 'rs-namenode' @('hdfs', 'dfsadmin', '-report')
    if ($report -notmatch 'Live datanodes \(1\)') { throw 'no live DataNode' }
    $null = Invoke-InContainer 'rs-namenode' @('hdfs', 'dfs', '-test', '-d', '/reviewscope/output')
    'safe mode OFF, 1 DataNode, /reviewscope ready'
}
Add-Check 'YARN (ResourceManager has 1 NodeManager)' {
    $nodes = Invoke-InContainer 'rs-resourcemanager' @('yarn', 'node', '-list')
    if ($nodes -notmatch 'Total Nodes:1') { throw 'expected Total Nodes:1' }
    '1 NodeManager registered'
}
Add-Check 'python3 in rs-namenode' { Invoke-InContainer 'rs-namenode' @('python3', '--version') }
Add-Check 'python3 in rs-nodemanager' { Invoke-InContainer 'rs-nodemanager' @('python3', '--version') }
Add-Check 'Hadoop Streaming jar found' {
    $jar = Invoke-InContainer 'rs-namenode' @('bash', '-c', 'ls "${HADOOP_HOME:-/opt/hadoop}"/share/hadoop/tools/lib/hadoop-streaming-*.jar | head -n 1')
    if (-not $jar.Trim()) { throw 'jar not found' }
    $jar
}
Add-Check 'HBase REST (127.0.0.1:8085)' {
    $resp = Invoke-WebRequest -UseBasicParsing -Uri 'http://127.0.0.1:8085/version/cluster' -TimeoutSec 5
    "HBase $($resp.Content.Trim())"
}
Add-Check 'HBase tables readable (hbase:meta online)' {
    $resp = Invoke-WebRequest -UseBasicParsing -Uri 'http://127.0.0.1:8085/' -Headers @{ Accept = 'application/json' } -TimeoutSec 30
    $tables = @(($resp.Content | ConvertFrom-Json).table)
    "$($tables.Count) table(s)"
}
Add-Check 'MongoDB from rs-namenode (host.docker.internal:27017)' {
    $null = Invoke-InContainer 'rs-namenode' @('bash', '-c', 'timeout 5 bash -c "exec 3<>/dev/tcp/host.docker.internal/27017"')
    'TCP connect OK'
}

Write-Host ''
foreach ($row in $results) {
    $color = if ($row.Status -eq 'PASS') { 'Green' } else { 'Red' }
    Write-Host ('{0,-4}  {1,-52} {2}' -f $row.Status, $row.Check, $row.Detail) -ForegroundColor $color
}
Write-Host ''
$failed = @($results | Where-Object { $_.Status -eq 'FAIL' }).Count
if ($failed -gt 0) {
    Write-Host "$failed check(s) FAILED. See bigdata/README.md (Troubleshooting)." -ForegroundColor Red
    exit 1
}
Write-Host 'All checks PASSED.' -ForegroundColor Green
exit 0