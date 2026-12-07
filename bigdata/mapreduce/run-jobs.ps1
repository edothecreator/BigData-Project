[CmdletBinding()]
param()

$ErrorActionPreference = 'Stop'
$PSNativeCommandUseErrorActionPreference = $false

function Invoke-Docker {
    & docker @args
    if ($LASTEXITCODE -ne 0) {
        throw "docker $($args -join ' ') failed with exit code $LASTEXITCODE."
    }
}

$staging = $null
try {
    foreach ($container in @('rs-namenode', 'rs-nodemanager')) {
        $running = Invoke-Docker inspect --format '{{.State.Running}}' $container
        if ($running -ne 'true') {
            throw "$container is stopped. Start the ReviewScope Big Data cluster first."
        }
        try {
            Invoke-Docker exec $container python3 --version | Out-Host
        } catch {
            throw "python3 must run inside $container. Check the cluster image with Hamza. $($_.Exception.Message)"
        }
    }

    $directory = Invoke-Docker exec rs-namenode mktemp -d /tmp/reviewscope-mapreduce.XXXXXX
    if ($directory -cnotmatch '^/tmp/reviewscope-mapreduce\.[A-Za-z0-9]{6}$') {
        throw "Unexpected temporary directory returned by rs-namenode."
    }
    $staging = $directory

    foreach ($file in @('mapper.py', 'reducer.py', 'run-streaming.sh')) {
        Invoke-Docker cp (Join-Path $PSScriptRoot $file) "rs-namenode:$staging/$file" | Out-Host
    }
    $result = Invoke-Docker exec rs-namenode bash "$staging/run-streaming.sh" $staging
    if ($result -cnotmatch '^RESULT \{"businessRows":[0-9]+,"globalRows":[0-9]+,"seconds":[0-9]+\}$') {
        throw 'Hadoop did not return the expected RESULT line.'
    }
} catch {
    [Console]::Error.WriteLine($_.Exception.Message)
    exit 1
} finally {
    if ($staging) {
        & docker exec rs-namenode rm -rf -- $staging | Out-Null
        if ($LASTEXITCODE -ne 0) {
            [Console]::Error.WriteLine("Could not clean the temporary files in rs-namenode:$staging.")
        }
    }
}

Write-Output $result
