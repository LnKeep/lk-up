<#
.SYNOPSIS
  Smoke test for a compiled server binary (plan 5.9), PowerShell 7+.
.DESCRIPTION
  Starts the binary with a temporary LKUP_DATA_DIR, polls https://127.0.0.1:<port>/api/health with TLS
  verification disabled (local CA), asserts the six contract fields and that `version` equals the repo
  VERSION file, then stops the process. Exits non-zero on failure.
.PARAMETER Binary
  Path to lkup-server-<target>.exe (or any target's binary).
.NOTES
  Env: LKUP_PORT (default 8420), EXPECTED_VERSION (default: contents of VERSION).
#>
param(
  [Parameter(Mandatory = $true, Position = 0)]
  [string]$Binary
)

$ErrorActionPreference = "Stop"

$port = if ($env:LKUP_PORT) { $env:LKUP_PORT } else { "8420" }
$repoRoot = Resolve-Path (Join-Path $PSScriptRoot "..\..\..")
$expected = if ($env:EXPECTED_VERSION) {
  $env:EXPECTED_VERSION
} else {
  (Get-Content (Join-Path $repoRoot "VERSION") -Raw).Trim()
}

if (-not (Test-Path $Binary)) {
  Write-Host "smoke FAILED: binary not found: $Binary"
  exit 1
}
$binaryPath = (Resolve-Path $Binary).Path

# The binary is the `lkup` CLI with `serve` wired in (contracts §14): `--version` reports the
# embedded VERSION without starting anything.
$reported = (& $binaryPath --version | Out-String).Trim()
if ($LASTEXITCODE -ne 0) {
  Write-Host "smoke FAILED: $binaryPath --version exited $LASTEXITCODE"
  exit 1
}
if ($reported -ne $expected) {
  Write-Host "smoke FAILED: --version printed `"$reported`", expected `"$expected`""
  exit 1
}
Write-Host "--version OK: $reported"

$data = Join-Path ([System.IO.Path]::GetTempPath()) ("lkup-smoke-" + [guid]::NewGuid().ToString("N"))
New-Item -ItemType Directory -Path $data | Out-Null
$stdout = Join-Path $data "stdout.log"
$stderr = Join-Path $data "stderr.log"

$env:LKUP_DATA_DIR = $data
$env:LKUP_PORT = $port
$env:LKUP_HOST = "127.0.0.1"

Write-Host "starting $binaryPath on port $port (data dir $data)"
$proc = Start-Process -FilePath $binaryPath -PassThru -NoNewWindow `
  -RedirectStandardOutput $stdout -RedirectStandardError $stderr

$exitCode = 0
try {
  $body = $null
  for ($i = 0; $i -lt 60; $i++) {
    if ($proc.HasExited) { throw "server exited early with code $($proc.ExitCode)" }
    try {
      $body = Invoke-RestMethod -Uri "https://127.0.0.1:$port/api/health" -SkipCertificateCheck -TimeoutSec 5
      break
    } catch {
      Start-Sleep -Milliseconds 500
    }
  }
  if ($null -eq $body) { throw "no response from https://127.0.0.1:$port/api/health within 30 s" }

  $names = $body.PSObject.Properties.Name
  foreach ($field in @("version", "schema_v", "instance_id", "epoch", "fingerprint", "mode")) {
    if ($names -notcontains $field) { throw "field `"$field`" missing in: $($body | ConvertTo-Json -Compress)" }
  }
  if ($body.version -ne $expected) {
    throw "version mismatch: expected `"$expected`", got `"$($body.version)`""
  }
  if ($body.fingerprint -notmatch '^sha256:[A-Za-z0-9+/]+=*$') {
    throw "fingerprint is not sha256:<base64>: $($body.fingerprint)"
  }
  if ($body.PSObject.Properties.Name[-1] -ne "min_client_version") {
    throw "min_client_version is not the last health key: $($body | ConvertTo-Json -Compress)"
  }
  # `status` is the same binary querying the running server (exit 0, the health readout).
  $status = (& $binaryPath status --url "https://127.0.0.1:$port" | Out-String)
  if ($LASTEXITCODE -ne 0) { throw "$binaryPath status exited $LASTEXITCODE`: $status" }
  if ($status -notmatch "(?m)^version\s+$([regex]::Escape($expected))\s*$") {
    throw "status did not report version $expected`: $status"
  }
  Write-Host "status OK"
  Write-Host "smoke OK: $($body | ConvertTo-Json -Compress)"
} catch {
  Write-Host "smoke FAILED: $_"
  Write-Host "--- server output ---"
  Get-Content $stdout, $stderr -ErrorAction SilentlyContinue | Write-Host
  $exitCode = 1
} finally {
  if (-not $proc.HasExited) { Stop-Process -Id $proc.Id -Force -ErrorAction SilentlyContinue }
  Start-Sleep -Milliseconds 300
  Remove-Item -Recurse -Force $data -ErrorAction SilentlyContinue
}
exit $exitCode
