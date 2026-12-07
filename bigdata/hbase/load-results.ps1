<#
.SYNOPSIS
    Loads the MapReduce results from HDFS into HBase (stage 4 of the pipeline).
.DESCRIPTION
    1. Checks the rs-hbase REST gateway and creates missing tables.
    2. Pivots output A/B inside rs-namenode into ImportTsv files (validated).
    3. Truncates business_review_stats and global_review_stats.
    4. Bulk loads both tables with ImportTsv + completebulkload inside rs-hbase.
    5. Writes pipeline_meta row "latest" through the REST gateway.
    The last stdout line is: RESULT {"businessRows":N,"globalRows":M,"seconds":S}
.PARAMETER InputRows
    Rows exported to HDFS. When omitted, the script counts the lines of
    /reviewscope/input/reviews/part-*.tsv.
.EXAMPLE
    .\bigdata\hbase\load-results.ps1 -InputRows 6990280 -ExportSeconds 95 -MapReduceSeconds 210 -Limit 0
#>
[CmdletBinding()]
param(
    [ValidateRange(0, [long]::MaxValue)][long]$InputRows,
    [ValidateRange(0, [double]::MaxValue)][double]$ExportSeconds = 0,
    [ValidateRange(0, [double]::MaxValue)][double]$MapReduceSeconds = 0,
    [ValidateRange(0, [long]::MaxValue)][long]$Limit = 0,
    [string]$RestUrl = 'http://127.0.0.1:8085'
)

$ErrorActionPreference = 'Stop'
. (Join-Path $PSScriptRoot 'common.ps1')

$tables = @('business_review_stats', 'global_review_stats', 'pipeline_meta')
$clock = [Diagnostics.Stopwatch]::StartNew()
$namenodeDir = $null
$hbaseDir = $null
$hostDir = $null

try {
    # 1. HBase must answer through REST, and the tables must exist.
    Assert-ContainerRunning 'rs-hbase'
    $version = Wait-HBaseRest $RestUrl
    Write-Step "REST gateway $RestUrl answers (cluster version $version)"
    $missing = @($tables | Where-Object {
        $null -eq (Invoke-HBaseRest -BaseUrl $RestUrl -Path "/$_/schema" -AllowNotFound)
    })
    if ($missing.Count -gt 0) {
        Write-Step "Missing tables: $($missing -join ', ')"
        & (Join-Path $PSScriptRoot 'create-tables.ps1') | Out-Host
        if ($LASTEXITCODE -ne 0) { throw 'create-tables.ps1 failed.' }
    }

    # 2. Pivot output A/B next to HDFS. Nothing in HBase changes yet, so a bad
    #    or missing MapReduce output leaves the previous load intact.
    Assert-ContainerRunning 'rs-namenode'
    Invoke-Docker exec rs-namenode python3 --version | Out-Null
    $namenodeDir = New-ContainerTempDir 'rs-namenode' 'rs-hbase-pivot'
    Invoke-Docker cp (Join-Path $PSScriptRoot 'pivot_results.py') "rs-namenode:$namenodeDir/pivot_results.py" | Out-Null
    $pivotArgs = @('exec', 'rs-namenode', 'python3', "$namenodeDir/pivot_results.py", $namenodeDir)
    if (-not $PSBoundParameters.ContainsKey('InputRows')) { $pivotArgs += '--count-input' }
    Write-Step 'Pivoting MapReduce output in rs-namenode (one line per business)'
    $pivot = (Invoke-Docker @pivotArgs | Select-Object -Last 1) | ConvertFrom-Json
    if (-not $PSBoundParameters.ContainsKey('InputRows')) { $InputRows = [long]$pivot.inputRows }
    Write-Step ("{0} businesses, {1} (business, year) pairs, years {2}-{3}, {4} reviews" -f `
        $pivot.businessRows, $pivot.businessYearRows, $pivot.firstYear, $pivot.lastYear, $pivot.reviews)

    # Files move between containers with docker cp (byte-exact tar streams),
    # never through the PowerShell pipeline.
    $hostDir = Join-Path ([IO.Path]::GetTempPath()) ("rs-hbase-load-" + [guid]::NewGuid().ToString('N'))
    Invoke-Docker cp "rs-namenode:$namenodeDir/out" $hostDir | Out-Null
    $hbaseDir = New-ContainerTempDir 'rs-hbase' 'rs-hbase-load'
    Invoke-Docker cp (Join-Path $PSScriptRoot 'hbase-tasks.sh') "rs-hbase:$hbaseDir/hbase-tasks.sh" | Out-Null
    Invoke-Docker cp $hostDir "rs-hbase:$hbaseDir/data" | Out-Null

    # 3 + 4. Truncate, bulk load, count. Runs entirely inside rs-hbase.
    Write-Step 'Truncating and bulk loading (ImportTsv + completebulkload)'
    $load = (Invoke-Docker exec rs-hbase bash "$hbaseDir/hbase-tasks.sh" load $hbaseDir `
        $pivot.businessRows $pivot.globalRows | Select-Object -Last 1) | ConvertFrom-Json
    if ([long]$load.businessRows -ne [long]$pivot.businessRows -or [long]$load.globalRows -ne [long]$pivot.globalRows) {
        throw ("HBase holds {0} business / {1} global rows; the pivot produced {2} / {3}." -f `
            $load.businessRows, $load.globalRows, $pivot.businessRows, $pivot.globalRows)
    }

    # 5. pipeline_meta row "latest": every contract qualifier, as UTF-8 decimal strings.
    $loadSeconds = $clock.Elapsed.TotalSeconds
    $meta = [ordered]@{
        finished_at       = [DateTime]::UtcNow.ToString("yyyy-MM-dd'T'HH:mm:ss'Z'", $Invariant)
        input_rows        = $InputRows.ToString($Invariant)
        business_rows     = ([long]$load.businessRows).ToString($Invariant)
        global_rows       = ([long]$load.globalRows).ToString($Invariant)
        export_seconds    = Format-Seconds $ExportSeconds
        mapreduce_seconds = Format-Seconds $MapReduceSeconds
        load_seconds      = Format-Seconds $loadSeconds
        limit             = $Limit.ToString($Invariant)
    }
    $cells = @(foreach ($name in $meta.Keys) {
        @{ column = (ConvertTo-Base64Utf8 "m:$name"); '$' = (ConvertTo-Base64Utf8 $meta[$name]) }
    })
    $cellSet = @{ Row = @(@{ key = (ConvertTo-Base64Utf8 'latest'); Cell = $cells }) }
    Invoke-HBaseRest -BaseUrl $RestUrl -Method Put -Path '/pipeline_meta/latest' `
        -Body ($cellSet | ConvertTo-Json -Depth 6 -Compress) | Out-Null

    $stored = Get-HBaseRow $RestUrl 'pipeline_meta' 'latest'
    foreach ($name in $meta.Keys) {
        if ($null -eq $stored -or $stored["m:$name"] -ne $meta[$name]) {
            throw "pipeline_meta:latest did not read back m:$name = $($meta[$name])."
        }
    }
} catch {
    [Console]::Error.WriteLine("load-results: $($_.Exception.Message)")
    exit 1
} finally {
    Remove-ContainerTempDir 'rs-namenode' $namenodeDir
    Remove-ContainerTempDir 'rs-hbase' $hbaseDir
    if ($hostDir -and (Test-Path -LiteralPath $hostDir)) {
        Remove-Item -LiteralPath $hostDir -Recurse -Force
    }
}

Write-Host ''
Write-Host 'HBase load summary'
Write-Host ("  business_review_stats : {0} rows, {1} cells (years {2}-{3})" -f `
    $load.businessRows, $pivot.businessCells, $pivot.firstYear, $pivot.lastYear)
Write-Host ("  global_review_stats   : {0} rows (one per year)" -f $load.globalRows)
Write-Host ("  reviews in outputs    : {0} (exported rows: {1})" -f $pivot.reviews, $InputRows)
if ([long]$pivot.reviews -ne $InputRows) {
    Write-Warning 'The MapReduce outputs do not account for every exported row (malformed lines or a stale export).'
}
Write-Host ("  timings               : pivot {0} s, truncate {1} s, bulk load {2} s, count {3} s, total {4} s" -f `
    (Format-Seconds $pivot.seconds), $load.truncateSeconds, $load.importSeconds, $load.countSeconds, $meta.load_seconds)
Write-Host '  pipeline_meta:latest  :'
foreach ($name in $meta.Keys) { Write-Host ("    m:{0,-18} {1}" -f $name, $meta[$name]) }

Write-Output ('RESULT {{"businessRows":{0},"globalRows":{1},"seconds":{2}}}' -f `
    $load.businessRows, $load.globalRows, $meta.load_seconds)
