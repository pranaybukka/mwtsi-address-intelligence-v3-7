<#
.SYNOPSIS
  Checks the Windows bootstrap-password ACL handling (src/lib/owner-only-file.ts) on a real Windows machine.
.DESCRIPTION
  Runs the real app code through scripts/verify-windows-bootstrap-acl.ts and scripts/create-admin.ts with tsx,
  then checks the results with Get-Acl and icacls. Everything happens in a new folder under %TEMP%, which is
  removed at the end. Needs Node 24 and `npm ci`; no administrator rights.
  Usage, from the repository root:  powershell -ExecutionPolicy Bypass -File scripts\verify-windows-bootstrap-acl.ps1
  Prints PASS/FAIL per check and exits 1 if any check fails.
#>
[CmdletBinding()]
param([string]$DescribeAcl)
$ErrorActionPreference = 'Continue'

function Get-AclReport([string]$Path) {
  $acl = Get-Acl -LiteralPath $Path -ErrorAction Stop
  $rules = @($acl.Access | ForEach-Object {
      $sid = try { $_.IdentityReference.Translate([System.Security.Principal.SecurityIdentifier]).Value } catch { $_.IdentityReference.Value }
      [pscustomobject]@{ Sid = $sid; Name = $_.IdentityReference.Value; Rights = $_.FileSystemRights.ToString(); Type = $_.AccessControlType.ToString()
        Inherited = $_.IsInherited; Inheritance = $_.InheritanceFlags.ToString(); Propagation = $_.PropagationFlags.ToString() }
    })
  $icacls = (& (Join-Path $env:SystemRoot 'System32\icacls.exe') $Path 2>&1 | Out-String)
  [pscustomobject]@{ Path = $Path; Protected = $acl.AreAccessRulesProtected; Rules = $rules; Icacls = $icacls }
}
# Called back by the Node helper to read the staging folder's ACL while it still exists.
if ($DescribeAcl) { Get-AclReport $DescribeAcl | ConvertTo-Json -Depth 5 -Compress; exit 0 }

$script:failures = 0
function Report([string]$Name, [bool]$Ok, [string]$Detail = '') {
  if ($Ok) { Write-Host "PASS  $Name" -ForegroundColor Green }
  else { $script:failures++; Write-Host "FAIL  $Name$(if ($Detail) { ": $Detail" })" -ForegroundColor Red }
}
# Problems with an ACL that should be exactly one explicit Allow FullControl entry for the current user.
function Get-OwnerOnlyProblems($Report, [bool]$Folder) {
  $problems = @()
  if (-not $Report) { return @('no ACL was captured') }
  if (-not $Report.Protected) { $problems += 'inheritance is not removed' }
  $rules = @($Report.Rules)
  if ($rules.Count -ne 1) { $problems += "expected 1 ACE, found $($rules.Count): $(($rules | ForEach-Object { "$($_.Name) $($_.Type) $($_.Rights)" }) -join '; ')" }
  else {
    $rule = $rules[0]
    if ($rule.Sid -ne $mySid) { $problems += "ACE is for $($rule.Name) ($($rule.Sid)), not the current user" }
    if ($rule.Type -ne 'Allow' -or $rule.Rights -ne 'FullControl') { $problems += "ACE is $($rule.Type) $($rule.Rights), not Allow FullControl" }
    if ($rule.Inherited) { $problems += 'ACE is inherited' }
    if ($Folder -and $rule.Inheritance -ne 'ContainerInherit, ObjectInherit') { $problems += "folder ACE is inherited by '$($rule.Inheritance)', not files and folders" }
  }
  $aceLines = @(($Report.Icacls -split "`r?`n") | Where-Object { $_ -match ':\(' })
  if ($aceLines.Count -ne 1) { $problems += "icacls lists $($aceLines.Count) ACEs" }
  if ($Report.Icacls -match '\(I\)') { $problems += 'icacls shows an inherited (I) ACE' }
  return $problems
}
function Invoke-Helper([string[]]$Arguments) {
  $lines = @(& $tsx $helper @Arguments)
  $result = $lines | Where-Object { $_ -like 'RESULT *' } | Select-Object -Last 1
  if (-not $result) { return [pscustomobject]@{ ok = $false; error = "helper exited $LASTEXITCODE without a result" } }
  return $result.Substring(7) | ConvertFrom-Json
}
function Test-LeftNothing([string]$Name, [string]$Folder, $Result) {
  $left = @(Get-ChildItem -LiteralPath $Folder -Force)
  Report "$Name - no file or staging folder left" ($left.Count -eq 0) (($left | ForEach-Object Name) -join ', ')
  $password = if ($Result.secret) { ($Result.secret -split "`n" | Where-Object { $_ -like 'password: *' }) } else { $null }
  $found = @(Get-ChildItem -LiteralPath $work -Recurse -File -Force | Where-Object { $password -and [IO.File]::ReadAllText($_.FullName).Contains($password) })
  Report "$Name - secret not on disk" ($password -and $found.Count -eq 0) (($found | ForEach-Object FullName) -join ', ')
  Report "$Name - error names create-admin" ((-not $Result.ok) -and $Result.error -match 'Could not restrict' -and $Result.error -match 'npm run create-admin') "$($Result.error)"
}

if ($env:OS -ne 'Windows_NT') { Write-Host 'FAIL  This check must run on Windows.' -ForegroundColor Red; exit 2 }
$root = Split-Path -Parent $PSScriptRoot
$tsx = Join-Path $root 'node_modules\.bin\tsx.cmd'
$helper = Join-Path $PSScriptRoot 'verify-windows-bootstrap-acl.ts'
if (-not (Test-Path -LiteralPath $tsx)) { Write-Host "FAIL  $tsx not found. Install Node 24 and run npm ci first." -ForegroundColor Red; exit 2 }
$mySid = [System.Security.Principal.WindowsIdentity]::GetCurrent().User.Value
$env:MWTSI_VERIFY_HOST = (Get-Process -Id $PID).Path
$env:MWTSI_VERIFY_SCRIPT = $PSCommandPath
$savedDb = $env:ADDRESS_DB_PATH
$work = Join-Path ([IO.Path]::GetTempPath()) ('mwtsi-acl-verify-' + [guid]::NewGuid().ToString('N').Substring(0, 8))
New-Item -ItemType Directory -Path $work | Out-Null
Write-Host "Node $(node --version); user $([Security.Principal.WindowsIdentity]::GetCurrent().Name) ($mySid); work folder $work"
Push-Location $root
$denied = $null
try {
  # 1-2. Success path: staging folder and final file ACLs, content, no staging folder left.
  $folder = Join-Path $work 'ok'; New-Item -ItemType Directory -Path $folder | Out-Null
  $file = Join-Path $folder 'admin-bootstrap-password.txt'
  $r = Invoke-Helper @('write', $file)
  Report 'write - succeeds' ([bool]$r.ok) "$($r.error)"
  $p = Get-OwnerOnlyProblems $r.staging $true; Report 'staging folder - inheritance removed, only the current user with FullControl' ($p.Count -eq 0) ($p -join '; ')
  $p = Get-OwnerOnlyProblems $r.staged $false; Report 'file in staging folder - inheritance removed, only the current user with FullControl' ($p.Count -eq 0) ($p -join '; ')
  if (Test-Path -LiteralPath $file) {
    $p = Get-OwnerOnlyProblems (Get-AclReport $file) $false; Report 'final file - inheritance removed, only the current user with FullControl' ($p.Count -eq 0) ($p -join '; ')
    Report 'final file - content matches' ([IO.File]::ReadAllText($file) -ceq $r.secret)
  } else { Report 'final file - exists' $false }
  $left = @(Get-ChildItem -LiteralPath $folder -Force | Where-Object Name -ne 'admin-bootstrap-password.txt')
  Report 'final file - no staging folder left' ($left.Count -eq 0) (($left | ForEach-Object Name) -join ', ')

  # 3. Failures: a real ACL denial and two simulated ones.
  $folder = Join-Path $work 'deny'; New-Item -ItemType Directory -Path $folder | Out-Null
  $acl = Get-Acl -LiteralPath $folder
  $denied = New-Object System.Security.AccessControl.FileSystemAccessRule((New-Object System.Security.Principal.SecurityIdentifier($mySid)), 'CreateDirectories', 'Deny')
  $acl.AddAccessRule($denied); Set-Acl -LiteralPath $folder -AclObject $acl
  $r = Invoke-Helper @('write', (Join-Path $folder 'admin-bootstrap-password.txt'))
  Test-LeftNothing 'real failure (staging folder cannot be created)' $folder $r
  $acl = Get-Acl -LiteralPath $folder; [void]$acl.RemoveAccessRule($denied); Set-Acl -LiteralPath $folder -AclObject $acl; $denied = $null

  $folder = Join-Path $work 'rename'; New-Item -ItemType Directory -Path $folder | Out-Null
  Test-LeftNothing 'simulated rename failure (after the secret is written)' $folder (Invoke-Helper @('fail-rename', (Join-Path $folder 'admin-bootstrap-password.txt')))
  $folder = Join-Path $work 'tools'; New-Item -ItemType Directory -Path $folder | Out-Null
  Test-LeftNothing 'simulated missing whoami/icacls' $folder (Invoke-Helper @('fail-tools', (Join-Path $folder 'admin-bootstrap-password.txt')))

  # 4. create-admin end to end on empty data folders: the default admin, then another account.
  if ($env:MWTSI_BOOTSTRAP_ADMIN_PASSWORD) { Write-Warning 'MWTSI_BOOTSTRAP_ADMIN_PASSWORD is set, so no bootstrap file will be written.' }
  foreach ($account in @('admin', 'ops')) {
    $name = "create-admin $account"
    $data = Join-Path $work "data-$account"; $env:ADDRESS_DB_PATH = Join-Path $data 'address.db'
    $createArgs = @(Join-Path $root 'scripts\create-admin.ts'); if ($account -ne 'admin') { $createArgs += $account }
    $output = (& $tsx @createArgs 2>&1 | Out-String)
    Report "$name - exits 0" ($LASTEXITCODE -eq 0) $output
    $printed = [regex]::Matches($output, 'one-time password: (\S+)')
    Report "$name - prints one one-time password" ($printed.Count -eq 1)
    $password = if ($printed.Count -eq 1) { $printed[0].Groups[1].Value } else { '' }
    Report "$name - password appears once in the output" ($password -and ([regex]::Matches($output, [regex]::Escape($password))).Count -eq 1)
    $login = Invoke-Helper @('login', $account, $password)
    Report "$name - printed password signs in and must be changed" ($login.ok -and $login.mustChangePassword) "$($login.error)"
    $bootstrap = Join-Path $data 'admin-bootstrap-password.txt'
    if ($account -eq 'admin') {
      Report "$name - no stale bootstrap file is left" (-not (Test-Path -LiteralPath $bootstrap))
    } elseif (Test-Path -LiteralPath $bootstrap) {
      $p = Get-OwnerOnlyProblems (Get-AclReport $bootstrap) $false; Report "$name - bootstrap file: inheritance removed, only the current user with FullControl" ($p.Count -eq 0) ($p -join '; ')
      $adminPassword = ([regex]::Match([IO.File]::ReadAllText($bootstrap), '(?m)^password: (\S+)')).Groups[1].Value
      Report "$name - bootstrap file password is not in the output" ($adminPassword -and -not $output.Contains($adminPassword))
      $login = Invoke-Helper @('login', 'admin', $adminPassword)
      Report "$name - bootstrap file password signs in as admin and must be changed" ($login.ok -and $login.mustChangePassword) "$($login.error)"
    } else { Report "$name - bootstrap file for admin written" $false }
    $left = @(Get-ChildItem -LiteralPath $data -Force -Directory)
    Report "$name - no staging folder left" ($left.Count -eq 0) (($left | ForEach-Object Name) -join ', ')
  }
} catch {
  Report 'script error' $false "$_"
} finally {
  if ($denied) { $acl = Get-Acl -LiteralPath (Join-Path $work 'deny'); [void]$acl.RemoveAccessRule($denied); Set-Acl -LiteralPath (Join-Path $work 'deny') -AclObject $acl }
  Pop-Location
  $env:ADDRESS_DB_PATH = $savedDb
  Remove-Item -LiteralPath $work -Recurse -Force -ErrorAction SilentlyContinue
  if (Test-Path -LiteralPath $work) { Write-Warning "Could not remove $work" }
}
if ($script:failures) { Write-Host "$script:failures check(s) failed." -ForegroundColor Red; exit 1 }
Write-Host 'All checks passed.' -ForegroundColor Green; exit 0
