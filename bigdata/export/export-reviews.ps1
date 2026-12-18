param(
    [ValidateRange(0, [int]::MaxValue)]
    [int]$Limit = 0,
    [switch]$LocalOnly
)

$ErrorActionPreference = 'Stop'
$repoRoot = (Resolve-Path (Join-Path $PSScriptRoot '../..')).Path
$nodeScript = Join-Path $PSScriptRoot 'export-reviews.mjs'
$outputDir = Join-Path $repoRoot 'bigdata/.tmp/export'
$hdfsDir = '/reviewscope/input/reviews'
$containerTemp = '/tmp/reviewscope-export'
$timer = [System.Diagnostics.Stopwatch]::StartNew()

if (-not $LocalOnly) {
    if (-not (Get-Command docker -ErrorAction SilentlyContinue)) {
        throw 'Docker CLI was not found. Start Docker Desktop and ensure docker is on PATH.'
    }
    & docker info --format '{{.ServerVersion}}' *> $null
    if ($LASTEXITCODE -ne 0) { throw 'Docker is unavailable. Start Docker Desktop and try again.' }
    $running = & docker inspect --format '{{.State.Running}}' rs-namenode 2>$null
    if ($LASTEXITCODE -ne 0 -or ($running | Out-String).Trim() -ne 'true') {
        throw 'Container rs-namenode is not running. Start the Big Data cluster first.'
    }
}

$nodeArgs = @()
$envFile = Join-Path $repoRoot '.env.local'
if (Test-Path $envFile) { $nodeArgs += "--env-file=$envFile" }
$nodeArgs += @($nodeScript, '--limit', [string]$Limit, '--output-dir', $outputDir)
if ($LocalOnly) { $nodeArgs += '--local-only' }
$exportOutput = @(& node @nodeArgs)
if ($LASTEXITCODE -ne 0) { throw 'The MongoDB exporter failed; see its error output above.' }
$exportOutput | ForEach-Object { Write-Output $_ }
$resultLine = $exportOutput | Where-Object { $_ -match '^EXPORT_RESULT ' } | Select-Object -Last 1
if (-not $resultLine) { throw 'Exporter did not return its EXPORT_RESULT record.' }
$exportResult = $resultLine.Substring('EXPORT_RESULT '.Length) | ConvertFrom-Json
$expectedRows = [long]$exportResult.rows

if ($LocalOnly) {
    $timer.Stop()
    $seconds = [math]::Round($timer.Elapsed.TotalSeconds, 3)
    Write-Output "Local-only export complete: $expectedRows rows in $outputDir."
    Write-Output "RESULT {$([string]::Format('"rows":{0},"seconds":{1}', $expectedRows, $seconds))}"
    exit 0
}

& docker exec rs-namenode hdfs dfs -rm -r -f $hdfsDir *> $null
if ($LASTEXITCODE -ne 0) { throw 'Could not clear the existing HDFS review input directory.' }
& docker exec rs-namenode hdfs dfs -mkdir -p $hdfsDir
if ($LASTEXITCODE -ne 0) { throw 'Could not create the HDFS review input directory.' }
& docker exec rs-namenode sh -lc "mkdir -p '$containerTemp' && rm -f '$containerTemp'/part-*.tsv"
if ($LASTEXITCODE -ne 0) { throw 'Could not prepare temporary storage in rs-namenode.' }

$chunks = @(Get-ChildItem -LiteralPath $outputDir -Filter 'part-*.tsv' -File | Sort-Object Name)
foreach ($chunk in $chunks) {
    & docker cp $chunk.FullName "rs-namenode:${containerTemp}/"
    if ($LASTEXITCODE -ne 0) { throw "Could not copy $($chunk.Name) into rs-namenode." }
}
if ($chunks.Count -gt 0) {
    & docker exec rs-namenode sh -lc "hdfs dfs -put -f '$containerTemp'/part-*.tsv '$hdfsDir'"
    if ($LASTEXITCODE -ne 0) { throw 'Could not load the exported chunks into HDFS.' }
}

$lineCountText = & docker exec rs-namenode sh -lc "hdfs dfs -cat '$hdfsDir'/part-*.tsv 2>/dev/null | wc -l"
if ($LASTEXITCODE -ne 0) { throw 'Could not count the exported lines in HDFS.' }
$lineCount = [long](($lineCountText | Out-String).Trim())
if ($lineCount -ne $expectedRows) {
    throw "HDFS verification failed: expected $expectedRows rows, found $lineCount."
}

& docker exec rs-namenode sh -lc "rm -f '$containerTemp'/part-*.tsv"
if ($LASTEXITCODE -ne 0) { throw 'HDFS input was verified, but temporary container files could not be removed.' }
Remove-Item -LiteralPath $outputDir -Filter 'part-*.tsv' -Force
$timer.Stop()
$seconds = [math]::Round($timer.Elapsed.TotalSeconds, 3)
Write-Output "Loaded $lineCount rows into HDFS at $hdfsDir. Skipped rows: $($exportResult.skipped | ConvertTo-Json -Compress)."
Write-Output "RESULT {$([string]::Format('"rows":{0},"seconds":{1}', $lineCount, $seconds))}"
