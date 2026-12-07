<#
.SYNOPSIS
    Compares the HBase tables with MongoDB for -Count random businesses.
.DESCRIPTION
    Thin wrapper around verify-against-mongo.mjs (Node.js 18+ and the
    project's mongodb driver: run "npm ci" once in the repository root).
    Exit code: 0 = all PASS, 1 = mismatch, 2 = could not run.
.EXAMPLE
    .\bigdata\hbase\verify-against-mongo.ps1 -Count 20
#>
[CmdletBinding()]
param(
    [ValidateRange(1, 1000)][int]$Count = 10,
    [ValidateRange(0, 10000)][int]$LatencyRequests = 20,
    [string]$RestUrl = 'http://127.0.0.1:8085',
    [string]$MongoUri = 'mongodb://127.0.0.1:27017',
    [string]$Database = 'yelp_analytics'
)

if (-not (Get-Command node -ErrorAction SilentlyContinue)) {
    [Console]::Error.WriteLine('verify-against-mongo: Node.js 18+ is required (node was not found on PATH).')
    exit 2
}
# Passed through the environment so the connection string never shows up in
# the process list. The caller's values are restored afterwards.
$names = @('HBASE_REST_URL', 'MONGODB_URI', 'MONGODB_DB')
$saved = @{}
foreach ($name in $names) { $saved[$name] = [Environment]::GetEnvironmentVariable($name) }
try {
    $env:HBASE_REST_URL = $RestUrl
    $env:MONGODB_URI = $MongoUri
    $env:MONGODB_DB = $Database
    & node (Join-Path $PSScriptRoot 'verify-against-mongo.mjs') --count $Count --latency-requests $LatencyRequests
    $code = $LASTEXITCODE
} finally {
    foreach ($name in $names) { [Environment]::SetEnvironmentVariable($name, $saved[$name]) }
}
exit $code
