<#
.SYNOPSIS
  Stops the Big Data stack. -Volumes also deletes HDFS and HBase data.
#>
[CmdletBinding()]
param(
    [switch]$Volumes
)
# Continue: on PowerShell 5.1 native stderr output must not abort the script. Exit codes are checked explicitly.
$ErrorActionPreference = 'Continue'
. (Join-Path $PSScriptRoot 'common.ps1')

if (-not (Test-DockerRunning)) {
    Write-Error 'Docker is not running.'
    exit 1
}
$composeArgs = @('down')
if ($Volumes) {
    $composeArgs += '--volumes'
    Write-Host 'Removing containers AND named volumes (HDFS and HBase data will be deleted).' -ForegroundColor Yellow
} else {
    Write-Host 'Stopping containers. Data is kept in the named volumes.'
}
if ((Invoke-Compose @composeArgs) -ne 0) {
    Write-Error 'docker compose down failed.'
    exit 1
}
Write-Host 'Big Data stack is down.' -ForegroundColor Green
exit 0