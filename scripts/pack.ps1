param(
  [string]$Version = ""
)

$ErrorActionPreference = "Stop"
$root = Split-Path -Parent $PSScriptRoot
Push-Location $root
try {
  node scripts/pack.mjs $Version
  if ($LASTEXITCODE -ne 0) { throw "pack failed" }
} finally {
  Pop-Location
}
