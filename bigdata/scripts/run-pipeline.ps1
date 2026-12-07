<#
.SYNOPSIS
  Runs export -> MapReduce -> HBase load and prints a summary.
  -Limit N exports only N reviews (0 or omitted = all reviews).
#>
[CmdletBinding()]
param(
    [ValidateRange(0, [int]::MaxValue)]
    [int]$Limit = 0
)
$ErrorActionPreference = 'Stop'
. (Join-Path $PSScriptRoot 'common.ps1')

$exportScript = Join-Path $script:BigDataRoot 'export\export-reviews.ps1'
$jobsScript = Join-Path $script:BigDataRoot 'mapreduce\run-jobs.ps1'
$loadScript = Join-Path $script:BigDataRoot 'hbase\load-results.ps1'

function Stop-Pipeline([string]$Message) {
    [Console]::Error.WriteLine("PIPELINE FAILED: $Message")
    exit 1
}

$missing = @()
foreach ($stage in @(
        @{ Name = 'export'; Path = $exportScript; Rel = 'bigdata/export/export-reviews.ps1' },
        @{ Name = 'mapreduce'; Path = $jobsScript; Rel = 'bigdata/mapreduce/run-jobs.ps1' },
        @{ Name = 'hbase load'; Path = $loadScript; Rel = 'bigdata/hbase/load-results.ps1' })) {
    if (-not (Test-Path -LiteralPath $stage.Path -PathType Leaf)) { $missing += "$($stage.Name) ($($stage.Rel))" }
}
if ($missing.Count -gt 0) {
    Stop-Pipeline "stage not available yet: $($missing -join ', '). Merge that teammate's branch first."
}
if (-not (Test-DockerRunning)) { Stop-Pipeline 'Docker is not running.' }
foreach ($container in 'rs-namenode', 'rs-nodemanager', 'rs-hbase') {
    if (-not (Test-ContainerRunning $container)) {
        Stop-Pipeline "$container is not running. Run bigdata/scripts/up.ps1 first."
    }
}

function Invoke-Stage([string]$Name, [string]$Path, [string[]]$StageArgs) {
    Write-Host ''
    Write-Host "=== Stage: $Name ===" -ForegroundColor Cyan
    $watch = [Diagnostics.Stopwatch]::StartNew()
    $lines = New-Object System.Collections.ArrayList
    Push-Location $script:RepoRoot
    $previousPreference = $ErrorActionPreference
    $ErrorActionPreference = 'Continue'  # PowerShell 5.1 turns native stderr into errors otherwise
    try {
        $shell = (Get-Process -Id $PID).Path
        & $shell -NoProfile -ExecutionPolicy Bypass -File $Path @StageArgs 2>&1 | ForEach-Object {
            $text = "$_"
            [void]$lines.Add($text)
            Write-Host $text
        }
        $code = $LASTEXITCODE
    } finally {
        $ErrorActionPreference = $previousPreference
        Pop-Location
    }
    $watch.Stop()
    if ($code -ne 0) { Stop-Pipeline "stage '$Name' exited with code $code." }
    $resultLine = $lines | Where-Object { $_ -match '^RESULT \{.*\}\s*$' } | Select-Object -Last 1
    if (-not $resultLine) { Stop-Pipeline "stage '$Name' did not print a final 'RESULT {json}' line." }
    try {
        $result = ($resultLine -replace '^RESULT\s+', '') | ConvertFrom-Json
    } catch {
        Stop-Pipeline "stage '$Name' printed an invalid RESULT line: $resultLine"
    }
    Write-Host ("Stage '{0}' finished in {1:N1} s." -f $Name, $watch.Elapsed.TotalSeconds) -ForegroundColor Green
    return $result
}

$total = [Diagnostics.Stopwatch]::StartNew()

$export = Invoke-Stage 'export' $exportScript @('-Limit', "$Limit")
if ($null -eq $export.rows -or $null -eq $export.seconds) { Stop-Pipeline "export RESULT is missing 'rows' or 'seconds'." }

$jobs = Invoke-Stage 'mapreduce' $jobsScript @()
if ($null -eq $jobs.businessRows -or $null -eq $jobs.globalRows -or $null -eq $jobs.seconds) {
    Stop-Pipeline "mapreduce RESULT is missing 'businessRows', 'globalRows' or 'seconds'."
}

$load = Invoke-Stage 'hbase load' $loadScript @(
    '-InputRows', "$($export.rows)",
    '-ExportSeconds', "$($export.seconds)",
    '-MapReduceSeconds', "$($jobs.seconds)",
    '-Limit', "$Limit")
if ($null -eq $load.businessRows -or $null -eq $load.globalRows -or $null -eq $load.seconds) {
    Stop-Pipeline "hbase load RESULT is missing 'businessRows', 'globalRows' or 'seconds'."
}

$total.Stop()
Write-Host ''
Write-Host '=== Pipeline summary ===' -ForegroundColor Green
Write-Host ("  Limit                : {0}" -f $(if ($Limit -eq 0) { '0 (all reviews)' } else { $Limit }))
Write-Host ("  Export               : {0} rows in {1} s" -f $export.rows, $export.seconds)
Write-Host ("  MapReduce            : {0} business rows, {1} global rows in {2} s" -f $jobs.businessRows, $jobs.globalRows, $jobs.seconds)
Write-Host ("  HBase load           : {0} business rows, {1} global rows in {2} s" -f $load.businessRows, $load.globalRows, $load.seconds)
Write-Host ("  Total wall time      : {0:N1} s" -f $total.Elapsed.TotalSeconds)
$summary = [ordered]@{
    limit = $Limit; inputRows = $export.rows; businessRows = $load.businessRows; globalRows = $load.globalRows
    exportSeconds = $export.seconds; mapreduceSeconds = $jobs.seconds; loadSeconds = $load.seconds
    totalSeconds = [math]::Round($total.Elapsed.TotalSeconds, 1)
}
Write-Output ('RESULT ' + ($summary | ConvertTo-Json -Compress))
exit 0