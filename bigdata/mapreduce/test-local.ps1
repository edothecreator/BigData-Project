[CmdletBinding()]
param([string]$Python)

$ErrorActionPreference = 'Stop'

function Invoke-PythonScript([string]$Script, [string]$Job, [string]$InputText) {
    $startInfo = [Diagnostics.ProcessStartInfo]::new()
    $startInfo.FileName = $pythonCommand.Source
    $startInfo.Arguments = "$pythonFlags `"$(Join-Path $PSScriptRoot $Script)`" $Job"
    $startInfo.UseShellExecute = $false
    $startInfo.CreateNoWindow = $true
    $startInfo.RedirectStandardInput = $true
    $startInfo.RedirectStandardOutput = $true
    $startInfo.RedirectStandardError = $true
    $startInfo.StandardOutputEncoding = [Text.Encoding]::UTF8
    $startInfo.StandardErrorEncoding = [Text.Encoding]::UTF8

    $process = [Diagnostics.Process]::Start($startInfo)
    try {
        $stdout = $process.StandardOutput.ReadToEndAsync()
        $stderr = $process.StandardError.ReadToEndAsync()
        $stdin = [IO.StreamWriter]::new($process.StandardInput.BaseStream, [Text.UTF8Encoding]::new($false))
        try {
            $stdin.Write($InputText)
        } finally {
            $stdin.Dispose()
        }
        $process.WaitForExit()
        if ($process.ExitCode -ne 0) {
            throw "$Script $Job exited with code $($process.ExitCode). $($stderr.Result)"
        }
        [pscustomobject]@{ Output = $stdout.Result; ErrorText = $stderr.Result }
    } finally {
        $process.Dispose()
    }
}

function Sort-Tsv([string[]]$Rows) {
    [Array]::Sort($Rows, [StringComparer]::Ordinal)
    ($Rows -join "`n") + "`n"
}

try {
    if ($Python) {
        $pythonCommand = Get-Command $Python -CommandType Application
    } else {
        $pythonCommand = Get-Command python3, python, py -CommandType Application -ErrorAction SilentlyContinue |
            Select-Object -First 1
    }
    if (-not $pythonCommand) {
        throw 'Python 3 is required. Install it or pass -Python with the path to its executable.'
    }
    $pythonFlags = if ($pythonCommand.Name -in 'py.exe', 'py') { '-3' } else { '' }

    $fixtures = Join-Path $PSScriptRoot 'fixtures'
    $sample = Get-Content -LiteralPath (Join-Path $fixtures 'sample.tsv') -Raw -Encoding UTF8
    $counter = 'reporter:counter:reviewscope,bad_lines,1'

    foreach ($job in @('business_year', 'global_year')) {
        $clock = [Diagnostics.Stopwatch]::StartNew()
        $expected = (Get-Content -LiteralPath (Join-Path $fixtures "expected_$job.tsv") -Raw -Encoding UTF8) -replace "`r`n", "`n"
        $mapped = Invoke-PythonScript mapper.py $job $sample
        $badMessages = @($mapped.ErrorText -split '\r?\n' | Where-Object { $_ -ne '' })
        if ($badMessages.Count -ne 9 -or @($badMessages -cne $counter).Count -ne 0) {
            throw "$job emitted unexpected mapper stderr. $($mapped.ErrorText)"
        }

        $rows = $mapped.Output.TrimEnd("`n").Split("`n")
        if ($rows.Count -ne 33) {
            throw "$job emitted $($rows.Count) mapper rows. Expected 33."
        }
        $reduced = Invoke-PythonScript reducer.py $job (Sort-Tsv $rows.Clone())
        if ($reduced.Output -cne $expected -or $reduced.ErrorText) {
            throw "$job output differs from the expected TSV. $($reduced.Output)$($reduced.ErrorText)"
        }

        # Simulate two mappers combining their own sorted outputs before the shuffle.
        $splitAt = [int][Math]::Floor($rows.Count / 2)
        $firstHalf = Invoke-PythonScript reducer.py $job (Sort-Tsv $rows[0..($splitAt - 1)])
        $secondHalf = Invoke-PythonScript reducer.py $job (Sort-Tsv $rows[$splitAt..($rows.Count - 1)])
        $combinedRows = ($firstHalf.Output + $secondHalf.Output).TrimEnd("`n").Split("`n")
        $combined = Invoke-PythonScript reducer.py $job (Sort-Tsv $combinedRows)
        if ($combined.Output -cne $expected -or ($firstHalf.ErrorText + $secondHalf.ErrorText + $combined.ErrorText)) {
            throw "$job combiner path differs from the expected TSV. $($combined.Output)$($combined.ErrorText)"
        }

        $resultRows = $combined.Output.TrimEnd("`n").Split("`n")
        $reviewSum = ($resultRows | ForEach-Object { [long]($_.Split("`t")[2]) } | Measure-Object -Sum).Sum
        if ($reviewSum -ne $rows.Count) {
            throw "$job counts sum to $reviewSum. Expected $($rows.Count)."
        }
        Write-Output ('PASS {0} | {1} output rows, {2} valid inputs, {3} bad lines | {4:F3} s' -f
            $job, $resultRows.Count, $reviewSum, $badMessages.Count, $clock.Elapsed.TotalSeconds)
    }
} catch {
    [Console]::Error.WriteLine($_.Exception.Message)
    exit 1
}
