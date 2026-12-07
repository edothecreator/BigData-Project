<#
.SYNOPSIS
    Creates the three ReviewScope HBase tables if they are missing.
.DESCRIPTION
    Idempotent: existing tables and their data are kept. Runs
    create-tables.rb with "hbase shell -n" inside rs-hbase.
    Run from the repository root:  .\bigdata\hbase\create-tables.ps1
#>
[CmdletBinding()]
param()

$ErrorActionPreference = 'Stop'
. (Join-Path $PSScriptRoot 'common.ps1')

$staging = $null
try {
    Assert-ContainerRunning 'rs-hbase'
    $staging = New-ContainerTempDir 'rs-hbase' 'rs-hbase-tables'
    foreach ($file in @('create-tables.rb', 'hbase-tasks.sh')) {
        Invoke-Docker cp (Join-Path $PSScriptRoot $file) "rs-hbase:$staging/$file" | Out-Null
    }
    Write-Step 'Creating missing tables in rs-hbase (existing tables are kept)'
    $report = Invoke-Docker exec rs-hbase bash "$staging/hbase-tasks.sh" create-tables $staging
    $report | ForEach-Object { Write-Host "  $_" }

    $listed = @($report | Where-Object { $_ -match '^TABLE ' })
    if ($listed.Count -ne 3) {
        throw "Expected 3 tables in the HBase shell report, got $($listed.Count)."
    }
} catch {
    [Console]::Error.WriteLine("create-tables: $($_.Exception.Message)")
    exit 1
} finally {
    Remove-ContainerTempDir 'rs-hbase' $staging
}
Write-Step 'Tables ready: business_review_stats, global_review_stats, pipeline_meta'
