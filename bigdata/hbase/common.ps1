# Shared helpers, dot-sourced by the bigdata/hbase PowerShell scripts.
# Works with Windows PowerShell 5.1 and PowerShell 7+.

$PSNativeCommandUseErrorActionPreference = $false
$Invariant = [Globalization.CultureInfo]::InvariantCulture

function Write-Step([string]$Message) {
    Write-Host "[hbase] $Message"
}

# Runs docker with the given arguments and returns its stdout lines. Stderr is
# not redirected (so Windows PowerShell does not turn it into errors) and goes
# straight to the console.
function Invoke-Docker {
    $output = & docker @args
    if ($LASTEXITCODE -ne 0) {
        throw "docker $($args -join ' ') failed with exit code $LASTEXITCODE."
    }
    $output
}

function Assert-ContainerRunning([string]$Name) {
    $state = & docker inspect --format '{{.State.Running}}' $Name
    if ($LASTEXITCODE -ne 0 -or "$state".Trim() -ne 'true') {
        throw "Container $Name is not running. Start the Big Data stack first (bigdata/scripts/up.ps1)."
    }
}

function New-ContainerTempDir([string]$Container, [string]$Prefix) {
    $dir = "$(Invoke-Docker exec $Container mktemp -d "/tmp/$Prefix.XXXXXX")".Trim()
    if ($dir -cnotmatch "^/tmp/$([regex]::Escape($Prefix))\.[A-Za-z0-9]{6}$") {
        throw "Unexpected temporary directory '$dir' returned by $Container."
    }
    $dir
}

function Remove-ContainerTempDir([string]$Container, [string]$Dir) {
    if (-not $Dir) { return }
    & docker exec $Container rm -rf -- $Dir | Out-Null
    if ($LASTEXITCODE -ne 0) {
        [Console]::Error.WriteLine("Could not remove $Container`:$Dir.")
    }
}

function ConvertTo-Base64Utf8([string]$Text) {
    [Convert]::ToBase64String([Text.Encoding]::UTF8.GetBytes($Text))
}

function ConvertFrom-Base64Utf8([string]$Text) {
    [Text.Encoding]::UTF8.GetString([Convert]::FromBase64String($Text))
}

# One HTTP call to the HBase REST gateway. Returns the response, or $null for
# 404 when -AllowNotFound is set. Any other HTTP error throws.
function Invoke-HBaseRest {
    param(
        [Parameter(Mandatory)][string]$BaseUrl,
        [Parameter(Mandatory)][string]$Path,
        [string]$Method = 'Get',
        [string]$Body,
        [int]$TimeoutSec = 30,
        [switch]$AllowNotFound
    )
    $request = @{
        Method          = $Method
        Uri             = "$($BaseUrl.TrimEnd('/'))$Path"
        Headers         = @{ Accept = 'application/json' }
        TimeoutSec      = $TimeoutSec
        UseBasicParsing = $true
    }
    if ($PSBoundParameters.ContainsKey('Body')) {
        $request.ContentType = 'application/json'
        $request.Body = [Text.Encoding]::UTF8.GetBytes($Body)
    }
    try {
        Invoke-WebRequest @request
    } catch {
        $response = $_.Exception.Response
        if ($AllowNotFound -and $null -ne $response -and [int]$response.StatusCode -eq 404) {
            return $null
        }
        throw
    }
}

function Wait-HBaseRest([string]$BaseUrl, [int]$TimeoutSeconds = 90) {
    $deadline = (Get-Date).AddSeconds($TimeoutSeconds)
    while ($true) {
        try {
            $response = Invoke-HBaseRest -BaseUrl $BaseUrl -Path '/version/cluster' -TimeoutSec 10
            return "$($response.Content)".Trim()
        } catch {
            if ((Get-Date) -ge $deadline) {
                throw "HBase REST gateway at $BaseUrl did not answer within $TimeoutSeconds s: $($_.Exception.Message)"
            }
            Start-Sleep -Seconds 3
        }
    }
}

# Reads one row through REST and returns an ordered map qualifier -> string
# (for example 'm:finished_at' -> '2026-12-07T10:00:00Z'), or $null if absent.
function Get-HBaseRow([string]$BaseUrl, [string]$Table, [string]$RowKey) {
    $path = "/$Table/$([Uri]::EscapeDataString($RowKey))"
    $response = Invoke-HBaseRest -BaseUrl $BaseUrl -Path $path -AllowNotFound
    if ($null -eq $response) { return $null }
    $cells = [ordered]@{}
    foreach ($row in (($response.Content | ConvertFrom-Json).Row)) {
        foreach ($cell in $row.Cell) {
            $cells[(ConvertFrom-Base64Utf8 $cell.column)] = ConvertFrom-Base64Utf8 $cell.'$'
        }
    }
    $cells
}

function Format-Seconds([double]$Seconds) {
    [Math]::Round($Seconds, 1).ToString('0.0', $Invariant)
}
