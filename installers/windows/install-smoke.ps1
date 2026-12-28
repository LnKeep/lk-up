<#
.SYNOPSIS
  Install smoke for the Windows installer (plan 5.3; 4.3 items 9 and 10), PowerShell 7+.
.DESCRIPTION
  Runs on a disposable, elevated Windows machine (the windows-installer CI job); it installs a real
  Windows service, trusts a root certificate and edits the firewall, so never run it on a PC you use.

  0. With -UpgradeFrom (the installer that customers have now): that version is installed and filled
     with a plant (apps/server/scripts/upgrade-probe.ts: a paired session, people, a work order, an
     extra certificate address), its Assistant runs, and the new installer goes over it: same
     instance, same CA, the session and the data still there, the new program running. Then all of
     it is removed, so that step 1 starts on a clean machine.
  1. Silent install: the service "lkup" is running, automatic (not delayed) and restarts on failure;
     https://127.0.0.1:8420/api/health answers with the expected version through the Windows trust
     store (PowerShell and curl.exe/Schannel without -k, Edge and Chrome headless load the web app
     without a certificate error); certutil -store Root lists "LineKeeper Up Local CA <instance>";
     first-invite.txt exists and the setup log names the browser address without the code; the
     firewall rule allows TCP 8420; the data directory is SYSTEM + Administrators only; the Start
     menu entry exists; killing lkup.exe brings the server back (restart on failure). With
     -Assistant (the installer carries the LineKeeper Up Assistant, contracts section 129): the exe
     is in the program folder and the Start menu has "LineKeeper Up Assistant".
  2. A second silent install over the first (upgrade): same instance, same data, one firewall rule,
     one trusted CA.
  3. Silent uninstall: the service, the firewall rule, the trusted CA and the program files (the
     Assistant's exe and Start menu entry too) are gone; %ProgramData%\LineKeeper Up is kept.
  4. Silent install again: the kept data directory is used (same instance).
  5. With -Interactive (needs the runner's desktop session): the wizard is driven with the keyboard
     as a person would (Install, then Finish with the box checked). Without -Assistant that box
     opens LineKeeper Up in the browser, which must sign in with the first invite (the server
     deletes first-invite.txt). With -Assistant it starts the Assistant: its process must run with
     --invite <code> and register itself in HKCU Run with --tray (both asserted); that it pairs with
     the invite, which also deletes first-invite.txt, is only reported (a warning, not a failure)
     until a first green run shows it is stable on the runner. Screenshots of the Ready and Finish
     pages and of the browser or the Assistant go to LogDir.
  6. With -Interactive and -Assistant: a silent uninstall while the Assistant is still running must
     end it and remove its exe.
.PARAMETER Installer
  Path to lkup-setup-<version>.exe.
.PARAMETER ExpectedVersion
  The version /api/health must report.
.PARAMETER LogDir
  Where the setup logs and a copy of the service logs are written (uploaded by CI).
.PARAMETER ExpectedPublisher
  When set (a signed build), the installer and the installed lkup.exe, lkup-service.exe and Assistant
  must carry a valid Authenticode signature whose certificate subject has this common name.
.PARAMETER Assistant
  The installer was built with /DAssistantExe: assert the Assistant's exe and Start menu entry, and
  that the Finish page starts it instead of the browser.
.PARAMETER UpgradeFrom
  Path to the published lkup-setup exe; runs step 0. Needs bun on the PATH and `bun install` done.
.PARAMETER Interactive
  Also drive the wizard on the runner's desktop (steps 5 and 6).
#>
param(
  [Parameter(Mandatory = $true)][string]$Installer,
  [Parameter(Mandatory = $true)][string]$ExpectedVersion,
  [string]$LogDir = (Join-Path (Get-Location) "install-logs"),
  [string]$ExpectedPublisher = "",
  [string]$UpgradeFrom = "",
  [switch]$Assistant,
  [switch]$Interactive
)

$ErrorActionPreference = "Stop"
Set-StrictMode -Version Latest

$port = 8420
$base = "https://127.0.0.1:$port"
$dataDir = Join-Path $env:ProgramData "LineKeeper Up"
$appDir = Join-Path $env:ProgramFiles "LineKeeper Up"
$startMenuLink = Join-Path $env:ProgramData "Microsoft\Windows\Start Menu\Programs\LineKeeper Up.lnk"
$assistantName = "LineKeeper Up Assistant"
$assistantExe = Join-Path $appDir "$assistantName.exe"
$assistantLink = Join-Path $env:ProgramData "Microsoft\Windows\Start Menu\Programs\$assistantName.lnk"
$curl = Join-Path $env:SystemRoot "System32\curl.exe"
$certutil = Join-Path $env:SystemRoot "System32\certutil.exe"
$sc = Join-Path $env:SystemRoot "System32\sc.exe"
$caPrefix = "LineKeeper Up Local CA"
$systemSid = "S-1-5-18"
$adminsSid = "S-1-5-32-544"

New-Item -ItemType Directory -Force -Path $LogDir | Out-Null
$LogDir = (Resolve-Path $LogDir).Path
$setup = (Resolve-Path $Installer).Path

function Step([string]$Message) { Write-Host "`n== $Message" }

function Assert([bool]$Condition, [string]$Message) {
  if (-not $Condition) { throw "install smoke FAILED: $Message" }
  Write-Host "ok  $Message"
}

function Assert-Signed([string]$Path) {
  $sig = Get-AuthenticodeSignature -FilePath $Path
  $subject = if ($sig.SignerCertificate) { $sig.SignerCertificate.Subject } else { "no certificate" }
  Assert ($sig.Status -eq "Valid") "$(Split-Path -Leaf $Path): Authenticode signature is Valid (is $($sig.Status): $($sig.StatusMessage))"
  Assert ($subject -match "(^|, )CN=$([regex]::Escape($ExpectedPublisher))(,|$)") "$(Split-Path -Leaf $Path): signed by $ExpectedPublisher ($subject)"
  Assert ($null -ne $sig.TimeStamperCertificate) "$(Split-Path -Leaf $Path): the signature is timestamped"
}

function Invoke-Silent([string]$Exe, [string]$Log) {
  $arguments = @("/VERYSILENT", "/SUPPRESSMSGBOXES", "/NORESTART", "/LOG=`"$Log`"")
  Write-Host "> $Exe $($arguments -join ' ')"
  $proc = Start-Process -FilePath $Exe -ArgumentList $arguments -Wait -PassThru
  Write-Host "exit code $($proc.ExitCode)"
  return $proc.ExitCode
}

function Get-Health([switch]$Strict) {
  if ($Strict) {
    return Invoke-RestMethod -Uri "$base/api/health" -TimeoutSec 10
  }
  return Invoke-RestMethod -Uri "$base/api/health" -TimeoutSec 5 -SkipCertificateCheck
}

function Wait-Health([int]$Seconds) {
  $deadline = (Get-Date).AddSeconds($Seconds)
  while ((Get-Date) -lt $deadline) {
    try { return Get-Health } catch { Start-Sleep -Milliseconds 500 }
  }
  return $null
}

function Get-TrustedCas {
  return @(Get-ChildItem Cert:\LocalMachine\Root | Where-Object { $_.Subject -like "CN=$caPrefix*" })
}

function Get-FirewallRules {
  return @(Get-NetFirewallRule -DisplayName "LineKeeper Up" -ErrorAction SilentlyContinue)
}

function Get-Sids([string]$Path) {
  return @((Get-Acl -Path $Path).Access | ForEach-Object {
      $_.IdentityReference.Translate([System.Security.Principal.SecurityIdentifier]).Value
    } | Sort-Object -Unique)
}

# Headless Edge or Chrome loads the web app; a certificate the Windows store does not trust shows
# Chromium's "Privacy error" interstitial instead of the app's title.
function Test-Browser([string]$Name, [string]$Exe) {
  if (-not (Test-Path $Exe)) {
    Write-Host "skip $Name (not installed at $Exe)"
    return
  }
  $tempRoot = if ($env:RUNNER_TEMP) { $env:RUNNER_TEMP } else { [System.IO.Path]::GetTempPath() }
  $profileDir = Join-Path $tempRoot ("lkup-smoke-$Name-" + [guid]::NewGuid().ToString("N"))
  $out = Join-Path $LogDir "$Name-dump-dom.html"
  $err = Join-Path $LogDir "$Name-dump-dom.err.txt"
  $arguments = @("--headless=new", "--disable-gpu", "--no-first-run", "--no-default-browser-check",
    "--user-data-dir=`"$profileDir`"", "--virtual-time-budget=5000", "--dump-dom", "$base/")
  $proc = Start-Process -FilePath $Exe -ArgumentList $arguments -PassThru -NoNewWindow `
    -RedirectStandardOutput $out -RedirectStandardError $err
  if (-not $proc.WaitForExit(90000)) {
    Stop-Process -Id $proc.Id -Force -ErrorAction SilentlyContinue
    throw "install smoke FAILED: $Name did not finish loading $base/ within 90 s"
  }
  $dom = Get-Content -Raw -Path $out -ErrorAction SilentlyContinue
  if ($null -eq $dom) { $dom = "" }
  # The app rendered into #root: its scripts loaded over the trusted connection.
  Assert ($dom -match "<title>LineKeeper Up</title>" -and $dom -match 'id="root"><div' -and $dom -notmatch "ERR_CERT|Privacy error") `
    "$Name opens $base/ and runs the web app without a certificate warning (Windows trust store)"
}

function Wait-Until([scriptblock]$Condition, [int]$Seconds) {
  $deadline = (Get-Date).AddSeconds($Seconds)
  while ((Get-Date) -lt $deadline) {
    try { if (& $Condition) { return $true } } catch { }
    Start-Sleep -Milliseconds 500
  }
  return $false
}

# The Assistant's processes (the tray app, not its WebView2 children), with their command lines.
function Get-AssistantProcesses {
  return @(Get-CimInstance Win32_Process -Filter "Name = '$assistantName.exe'")
}

# The silent uninstaller copies itself to %TEMP% and finishes there; wait for its effects.
function Wait-Uninstall([string]$Uninstaller) {
  $deadline = (Get-Date).AddSeconds(120)
  while ((Get-Date) -lt $deadline -and ((Test-Path $Uninstaller) -or (Get-Service -Name lkup -ErrorAction SilentlyContinue))) {
    Start-Sleep -Seconds 1
  }
}

function Save-Screenshot([string]$Name) {
  try {
    Add-Type -AssemblyName System.Windows.Forms, System.Drawing
    $bounds = [System.Windows.Forms.Screen]::PrimaryScreen.Bounds
    $bitmap = New-Object System.Drawing.Bitmap $bounds.Width, $bounds.Height
    $graphics = [System.Drawing.Graphics]::FromImage($bitmap)
    $graphics.CopyFromScreen($bounds.Location, [System.Drawing.Point]::Empty, $bounds.Size)
    $bitmap.Save((Join-Path $LogDir "$Name.png"), [System.Drawing.Imaging.ImageFormat]::Png)
    $graphics.Dispose()
    $bitmap.Dispose()
    Write-Host "screenshot $Name.png"
  } catch {
    Write-Host "screenshot $Name failed: $_"
  }
}

function Save-ServiceLogs([string]$Label) {
  $target = Join-Path $LogDir "service-logs-$Label"
  if (Test-Path (Join-Path $dataDir "logs")) {
    New-Item -ItemType Directory -Force -Path $target | Out-Null
    Copy-Item -Path (Join-Path $dataDir "logs\*") -Destination $target -Recurse -Force -ErrorAction SilentlyContinue
  }
}

$installLog = Join-Path $LogDir "1-install.log"
$upgradeLog = Join-Path $LogDir "2-upgrade.log"
$uninstallLog = Join-Path $LogDir "3-uninstall.log"
$reinstallLog = Join-Path $LogDir "4-reinstall.log"
$uninstallRunningLog = Join-Path $LogDir "6-uninstall-assistant-running.log"

$failed = $false
try {
  Assert (-not (Get-Service -Name lkup -ErrorAction SilentlyContinue)) "no lkup service before the first install"
  if ($ExpectedPublisher) {
    Step "0. Signature of the installer"
    Assert-Signed (Resolve-Path $Installer).Path
  }

  # ---------------------------------------------------------------- 0. over the published version
  if ($UpgradeFrom) {
    Step "the published version, then the new one over it"
    $published = (Resolve-Path $UpgradeFrom).Path
    $probe = Join-Path $PSScriptRoot "..\..\apps\server\scripts\upgrade-probe.ts"
    $probeState = Join-Path $LogDir "upgrade-state"
    $serverExe = Join-Path $appDir "lkup.exe"
    Assert (-not (Test-Path (Join-Path $dataDir "lkup.db"))) "no data before the published version"
    $code = Invoke-Silent $published (Join-Path $LogDir "0-published.log")
    Assert ($code -eq 0) "the published setup exit code 0 (got $code)"
    $health = Wait-Health 60
    Assert ($null -ne $health) "the published version $($health.version) answers"
    $oldVersion = $health.version
    $oldHash = (Get-FileHash $serverExe).Hash
    & bun $probe seed --data-dir $dataDir --state $probeState | Write-Host
    Assert ($LASTEXITCODE -eq 0) "the published version was filled with a plant"
    if ($Assistant -and (Test-Path $assistantExe)) {
      Start-Process -FilePath $assistantExe -ArgumentList "--tray"
      Start-Sleep -Seconds 5
      Assert (@(Get-AssistantProcesses).Count -gt 0) "the published Assistant runs in the tray"
    }

    $code = Invoke-Silent $setup (Join-Path $LogDir "0-over-published.log")
    Assert ($code -eq 0) "the new setup over $oldVersion exit code 0 (got $code)"
    $health = Wait-Health 60
    Assert ($null -ne $health -and $health.version -eq $ExpectedVersion) "$ExpectedVersion answers after $oldVersion"
    Assert ((Get-FileHash $serverExe).Hash -ne $oldHash) "lkup.exe was replaced"
    Assert ((Get-Service -Name lkup).Status -eq "Running") "service lkup is Running after the update"
    Assert ((Get-Service -Name lkup).StartType -eq "Automatic") "service lkup still starts with Windows"
    if ($Assistant) {
      Assert (Test-Path $assistantExe) "the Assistant is installed"
      Assert (@(Get-AssistantProcesses).Count -eq 0) "the published Assistant was ended before its exe was replaced"
    }
    Assert (@(Get-FirewallRules).Count -eq 1) "one firewall rule"
    Assert (@(Get-TrustedCas).Count -eq 1) "one trusted LineKeeper Up CA"
    $null = Get-Health -Strict
    & bun $probe check --data-dir $dataDir --state $probeState | Write-Host
    Assert ($LASTEXITCODE -eq 0) "the plant, the session and the certificate survived the update"

    Step "a clean machine again"
    $uninstaller = Join-Path $appDir "unins000.exe"
    $null = Invoke-Silent $uninstaller (Join-Path $LogDir "0-uninstall.log")
    Wait-Uninstall $uninstaller
    Assert (-not (Get-Service -Name lkup -ErrorAction SilentlyContinue)) "service lkup removed"
    Save-ServiceLogs "over-published"
    Remove-Item -LiteralPath $dataDir -Recurse -Force
  }

  # ---------------------------------------------------------------- 1. install
  Step "silent install"
  $code = Invoke-Silent $setup $installLog
  Assert ($code -eq 0) "setup exit code 0 (got $code)"

  $svc = Get-Service -Name lkup -ErrorAction SilentlyContinue
  Assert ($null -ne $svc) "service lkup exists"
  Assert ($svc.Status -eq "Running") "service lkup is Running (is $($svc.Status))"
  Assert ($svc.StartType -eq "Automatic") "service lkup starts automatically (is $($svc.StartType))"
  $svcKey = Get-ItemProperty "HKLM:\SYSTEM\CurrentControlSet\Services\lkup"
  Assert ($svcKey.ImagePath -like "*$appDir\lkup-service.exe*") "service runs $appDir\lkup-service.exe ($($svcKey.ImagePath))"
  if ($ExpectedPublisher) {
    Assert-Signed (Join-Path $appDir "lkup.exe")
    Assert-Signed (Join-Path $appDir "lkup-service.exe")
    if ($Assistant) { Assert-Signed $assistantExe }
  }
  # Plain Automatic, not delayed: the registry value is missing or 0 (the server waits for the network itself).
  $delayed = if ($svcKey.PSObject.Properties.Name -contains "DelayedAutostart") { $svcKey.DelayedAutostart } else { 0 }
  Assert ($delayed -ne 1) "service start is automatic and not delayed (DelayedAutostart = $delayed)"
  $failure = (& $sc qfailure lkup | Out-String)
  Assert ($failure -match "RESTART") "service restarts on failure"

  $health = Wait-Health 30
  Assert ($null -ne $health) "$base/api/health answers"
  Assert ($health.version -eq $ExpectedVersion) "health version $($health.version) = $ExpectedVersion"
  $instance = $health.instance_id
  Write-Host "instance $instance, fingerprint $($health.fingerprint)"

  $strict = Get-Health -Strict
  Assert ($strict.instance_id -eq $instance) "PowerShell trusts $base without -SkipCertificateCheck"
  $curlOut = & $curl --silent --show-error --fail --ssl-no-revoke --max-time 10 "$base/api/health" 2>&1 | Out-String
  Assert ($LASTEXITCODE -eq 0 -and $curlOut -match [regex]::Escape($instance)) "curl.exe (Schannel) trusts $base without -k: $($curlOut.Trim())"
  $page = Invoke-WebRequest -Uri "$base/sign-in" -TimeoutSec 10
  Assert ($page.StatusCode -eq 200 -and $page.Content -match "<title>LineKeeper Up</title>") "the web app is served at $base/sign-in"

  $store = (& $certutil -store Root | Out-String)
  Assert ($store -match [regex]::Escape("$caPrefix $instance")) "certutil -store Root lists `"$caPrefix $instance`""
  Assert (@(Get-TrustedCas).Count -eq 1) "exactly one LineKeeper Up CA in LocalMachine\Root"

  Test-Browser "edge" (Join-Path ${env:ProgramFiles(x86)} "Microsoft\Edge\Application\msedge.exe")
  Test-Browser "chrome" (Join-Path $env:ProgramFiles "Google\Chrome\Application\chrome.exe")

  $inviteFile = Join-Path $dataDir "first-invite.txt"
  Assert (Test-Path $inviteFile) "first-invite.txt exists"
  $invite = (Get-Content -Raw $inviteFile).Trim()
  Assert ($invite -match "^[A-Z2-7]{4}-[A-Z2-7]{4}$") "first-invite.txt holds an invite code"

  $log = Get-Content -Raw $installLog
  if ($Assistant) {
    Assert ($log -match [regex]::Escape("Finish page runs: $assistantName.exe --invite <first invite>")) "setup log: the Finish page runs the Assistant with --invite <invite>"
  } else {
    Assert ($log -match [regex]::Escape("browser address: $base/sign-in?code=<first invite>")) "setup log: the Finish page opens $base/sign-in?code=<invite>"
  }
  Assert ($log -match "service installed=1, CA trusted=1, server answered=1, first invite=1") "setup log: service installed, CA trusted, server answered, invite found"
  Assert ($log -notmatch [regex]::Escape($invite)) "setup log does not contain the invite code"

  $rules = @(Get-FirewallRules)
  Assert ($rules.Count -eq 1) "one firewall rule `"LineKeeper Up`" (found $($rules.Count))"
  $rule = $rules[0]
  $portFilter = $rule | Get-NetFirewallPortFilter
  Assert ($rule.Enabled -eq "True" -and $rule.Direction -eq "Inbound" -and $rule.Action -eq "Allow") "firewall rule is enabled, inbound, allow"
  Assert ($portFilter.Protocol -eq "TCP" -and "$($portFilter.LocalPort)" -eq "$port") "firewall rule opens TCP $port"

  $acl = Get-Acl -Path $dataDir
  Assert $acl.AreAccessRulesProtected "data directory does not inherit ProgramData's ACL"
  $sids = (Get-Sids $dataDir) -join ","
  $expectedSids = (@($systemSid, $adminsSid) | Sort-Object) -join ","
  Assert ($sids -eq $expectedSids) "data directory: SYSTEM and Administrators only ($sids)"
  foreach ($name in @("ca.key", "instance.key", "lkup.db", "first-invite.txt")) {
    $fileSids = Get-Sids (Join-Path $dataDir $name)
    $others = @($fileSids | Where-Object { $_ -ne $systemSid -and $_ -ne $adminsSid })
    Assert ($others.Count -eq 0) "$name is readable by SYSTEM and Administrators only ($($fileSids -join ', '))"
  }

  $serviceLog = Get-ChildItem -Path (Join-Path $dataDir "logs") -Filter "lkup-service*.out*.log" -ErrorAction SilentlyContinue |
    Select-Object -First 1
  Assert ($null -ne $serviceLog) "the server's output is logged under $dataDir\logs"
  Assert ((Get-Content -Raw $serviceLog.FullName) -match "listening on https://") "the service log shows the server listening"

  Assert (Test-Path $startMenuLink) "Start menu entry exists"
  Assert ((Get-Content -Raw (Join-Path $appDir "LineKeeper Up.url")) -match [regex]::Escape("URL=$base/")) "Start menu entry opens $base/"
  if ($Assistant) {
    Assert (Test-Path $assistantExe) "the Assistant is installed: $assistantExe"
    Assert (Test-Path $assistantLink) "Start menu entry `"$assistantName`" exists"
    $target = (New-Object -ComObject WScript.Shell).CreateShortcut($assistantLink).TargetPath
    Assert ($target -eq $assistantExe) "the Start menu entry `"$assistantName`" starts $assistantExe ($target)"
  }

  Step "restart on failure"
  $pidBefore = (Get-Process -Name lkup).Id
  Stop-Process -Id $pidBefore -Force
  Start-Sleep -Seconds 2
  $back = Wait-Health 60
  Assert ($null -ne $back -and $back.instance_id -eq $instance) "the service restarts the server after it is killed"
  Assert ((Get-Process -Name lkup).Id -ne $pidBefore) "a new lkup.exe process runs"

  # ---------------------------------------------------------------- 2. upgrade
  Step "silent upgrade over the first install"
  $marker = Join-Path $dataDir "smoke-marker.txt"
  Set-Content -Path $marker -Value "kept"
  $caBefore = (Get-FileHash (Join-Path $dataDir "ca.crt")).Hash
  $code = Invoke-Silent $setup $upgradeLog
  Assert ($code -eq 0) "upgrade exit code 0 (got $code)"
  Assert ((Get-Content -Raw $upgradeLog) -match "an existing LineKeeper Up service was found") "upgrade stopped and re-registered the running service"
  Assert ((Get-Service -Name lkup).Status -eq "Running") "service lkup is Running after the upgrade"
  $health = Wait-Health 30
  Assert ($null -ne $health -and $health.version -eq $ExpectedVersion) "health answers after the upgrade"
  Assert ($health.instance_id -eq $instance) "same instance id after the upgrade"
  Assert (Test-Path $marker) "data directory kept by the upgrade"
  Assert ((Get-FileHash (Join-Path $dataDir "ca.crt")).Hash -eq $caBefore) "same CA after the upgrade"
  Assert ((Get-Content -Raw $inviteFile).Trim() -eq $invite) "the unused first invite is kept"
  Assert (@(Get-FirewallRules).Count -eq 1) "still one firewall rule"
  Assert (@(Get-TrustedCas).Count -eq 1) "still one trusted LineKeeper Up CA"
  $null = Get-Health -Strict
  if ($Assistant) { Assert (Test-Path $assistantExe) "the Assistant is still installed after the upgrade" }

  # ---------------------------------------------------------------- 3. uninstall
  Step "silent uninstall"
  $uninstaller = Join-Path $appDir "unins000.exe"
  Assert (Test-Path $uninstaller) "uninstaller exists"
  $null = Invoke-Silent $uninstaller $uninstallLog
  Wait-Uninstall $uninstaller
  Assert (-not (Get-Service -Name lkup -ErrorAction SilentlyContinue)) "service lkup removed"
  Assert (-not (Get-Process -Name lkup -ErrorAction SilentlyContinue)) "no lkup.exe running"
  Assert (@(Get-FirewallRules).Count -eq 0) "firewall rule removed"
  Assert (@(Get-TrustedCas).Count -eq 0) "LineKeeper Up CA removed from LocalMachine\Root"
  Assert (-not (Test-Path (Join-Path $appDir "lkup.exe"))) "program files removed"
  Assert (-not (Test-Path $startMenuLink)) "Start menu entry removed"
  if ($Assistant) {
    Assert (-not (Test-Path $assistantExe)) "the Assistant's exe removed"
    Assert (-not (Test-Path $assistantLink)) "the Assistant's Start menu entry removed"
  }
  foreach ($name in @("config.json", "lkup.db", "ca.crt", "ca.key", "instance.key", "first-invite.txt", "smoke-marker.txt")) {
    Assert (Test-Path (Join-Path $dataDir $name)) "kept $dataDir\$name"
  }

  # ---------------------------------------------------------------- 4. reinstall
  Step "silent install over the kept data directory"
  $code = Invoke-Silent $setup $reinstallLog
  Assert ($code -eq 0) "reinstall exit code 0 (got $code)"
  $health = Wait-Health 30
  Assert ($null -ne $health -and $health.instance_id -eq $instance) "the reinstalled server uses the kept data (same instance)"
  $null = Get-Health -Strict
  Assert (@(Get-TrustedCas).Count -eq 1) "the kept CA is trusted again"
  if ($Assistant) { Assert (Test-Path $assistantExe) "the Assistant is installed again" }

  if ($Interactive) {
    # ------------------------------------------------------------ 5. the wizard, as a person runs it
    Step "interactive upgrade: Ready page, Finish page, the Assistant or the browser"
    $uiLog = Join-Path $LogDir "5-interactive.log"
    $title = "Setup - LineKeeper Up"
    $shell = New-Object -ComObject WScript.Shell
    # The runner's Edge has never run: without this policy its welcome screen covers the page in
    # the last screenshot (the sign-in happens behind it either way).
    $edgePolicy = "HKLM:\SOFTWARE\Policies\Microsoft\Edge"
    New-Item -Path $edgePolicy -Force | Out-Null
    New-ItemProperty -Path $edgePolicy -Name HideFirstRunExperience -Value 1 -PropertyType DWord -Force | Out-Null
    $null = Start-Process -FilePath $setup -ArgumentList @("/LANG=english", "/LOG=`"$uiLog`"") -PassThru
    Assert (Wait-Until { $shell.AppActivate($title) } 60) "the wizard window `"$title`" opens"
    Start-Sleep -Seconds 2
    Save-Screenshot "5a-ready-page"
    $null = $shell.AppActivate($title)
    $shell.SendKeys("{ENTER}")
    $finished = Wait-Until { (Get-Content -Raw $uiLog) -match "LineKeeper Up install result" } 300
    Assert $finished "the wizard installs and reaches the Finish page"
    Start-Sleep -Seconds 3
    Save-Screenshot "5b-finish-page"
    Assert ((Get-Content -Raw $uiLog) -match "server answered=1, first invite=1") "the Finish page has the first invite"
    $null = $shell.AppActivate($title)
    $shell.SendKeys("{ENTER}")
    if ($Assistant) {
      # The box now starts the Assistant as the person who ran Setup, with the first invite.
      $started = Wait-Until { @(Get-AssistantProcesses).Count -gt 0 } 60
      Assert $started "the Finish page started the Assistant"
      $commandLine = [string](Get-AssistantProcesses | Select-Object -First 1).CommandLine
      Assert ($commandLine -match "--invite [A-Z2-7]{4}-[A-Z2-7]{4}") "the Assistant runs with --invite <the first invite> (the code is not logged)"
      # Its first run turns autostart on: an HKCU Run entry that starts it in the tray.
      $runKey = "HKCU:\Software\Microsoft\Windows\CurrentVersion\Run"
      $autostart = Wait-Until {
        @((Get-ItemProperty $runKey).PSObject.Properties | Where-Object { $_.Value -is [string] -and $_.Value -match "LineKeeper Up Assistant\.exe.*--tray" }).Count -eq 1
      } 60
      Assert $autostart "the Assistant registered itself to start with Windows (HKCU Run, --tray)"
      # Pairing is the owner's check (contracts section 129); here it is only observed. The invite
      # is single-use and the server deletes first-invite.txt when it is used, as for the browser.
      $paired = Wait-Until { -not (Test-Path $inviteFile) } 90
      Start-Sleep -Seconds 3
      Save-Screenshot "5c-assistant"
      if ($paired) {
        Write-Host "ok  the Assistant paired with the first invite (first-invite.txt is gone)"
      } else {
        Write-Host "::warning::the Assistant did not use the first invite within 90 s (first-invite.txt is still there); see 5c-assistant.png"
      }
    } else {
      $signedIn = Wait-Until { -not (Test-Path $inviteFile) } 120
      Start-Sleep -Seconds 5
      Save-Screenshot "5c-browser"
      Assert $signedIn "the browser opened by Finish signed in with the first invite (first-invite.txt is gone)"
    }
  }

  if ($Interactive -and $Assistant) {
    # ------------------------------------------------------------ 6. uninstall with the Assistant running
    Step "silent uninstall while the Assistant runs"
    Assert (@(Get-AssistantProcesses).Count -gt 0) "the Assistant is still running"
    $null = Invoke-Silent $uninstaller $uninstallRunningLog
    Wait-Uninstall $uninstaller
    Assert (@(Get-AssistantProcesses).Count -eq 0) "the uninstaller ended the running Assistant"
    Assert (-not (Test-Path $assistantExe)) "the Assistant's exe is removed although it was running"
    Assert (-not (Test-Path $assistantLink)) "the Assistant's Start menu entry is removed"
    Assert (-not (Get-Service -Name lkup -ErrorAction SilentlyContinue)) "service lkup removed"
    Assert (Test-Path (Join-Path $dataDir "lkup.db")) "the data directory is kept"
  }

  Write-Host "`ninstall smoke OK: $setup ($ExpectedVersion, instance $instance)"
} catch {
  $failed = $true
  Write-Host "`n$_"
  Write-Host "--- service state"
  & $sc query lkup 2>&1 | Write-Host
  & $sc qc lkup 2>&1 | Write-Host
  Write-Host "--- Service Control Manager events"
  Get-WinEvent -FilterHashtable @{ LogName = "System"; ProviderName = "Service Control Manager" } -MaxEvents 20 -ErrorAction SilentlyContinue |
    ForEach-Object { Write-Host "$($_.TimeCreated) $($_.Message)" }
} finally {
  Save-ServiceLogs "final"
}
if ($failed) { exit 1 }
exit 0
