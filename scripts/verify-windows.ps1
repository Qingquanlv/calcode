<#
.SYNOPSIS
  CalCode Windows 10/11 (x64 / ARM64) verification & packaging acceptance script.
.DESCRIPTION
  Runs environment diagnostics, CLI tool detection (Git, gh, glab, Codex, Claude Code,
  AGY CLI, OpenCode, DeepSeek Harness), full typecheck/tests/build, and optionally
  builds Windows NSIS/Portable installers via electron-builder.
.PARAMETER BuildInstaller
  Also build the Windows NSIS installer for the current architecture (x64 or arm64).
.PARAMETER BuildPortable
  Also build the Windows Portable executable (x64).
.PARAMETER SkipTests
  Skip npm test and run only environment checks + typecheck + build.
#>
[CmdletBinding()]
param(
  [switch]$BuildInstaller,
  [switch]$BuildPortable,
  [switch]$SkipTests
)

$ErrorActionPreference = 'Stop'
Set-StrictMode -Version Latest

function Write-Section($Title) {
  Write-Host "`n============================================================" -ForegroundColor Cyan
  Write-Host " $Title" -ForegroundColor Cyan
  Write-Host "============================================================" -ForegroundColor Cyan
}

function Find-Cli($Name) {
  $cmd = Get-Command $Name -ErrorAction SilentlyContinue
  if ($null -eq $cmd) { return $null }
  return $cmd.Source
}

$RepoRoot = Resolve-Path (Join-Path $PSScriptRoot '..')
Set-Location $RepoRoot

Write-Section "1. Windows Host Environment"
$osInfo = Get-CimInstance Win32_OperatingSystem
$arch = $env:PROCESSOR_ARCHITECTURE
Write-Host "OS          : $($osInfo.Caption) ($($osInfo.Version))"
Write-Host "Architecture: $arch"
Write-Host "PowerShell  : $($PSVersionTable.PSVersion)"
Write-Host "Repo Root   : $RepoRoot"
Write-Host "APPDATA     : $env:APPDATA"
Write-Host "LOCALAPPDATA: $env:LOCALAPPDATA"

$nodePath = Find-Cli 'node'
if (-not $nodePath) { throw 'Node.js 24+ is required but not found in PATH.' }
$nodeVersion = (& node -v).Trim()
Write-Host "Node.js     : $nodeVersion ($nodePath)"
if (-not ($nodeVersion -match '^v(2[4-9]|[3-9]\d)\.')) {
  Write-Warning "CalCode requires Node.js >= 24 (built-in node:sqlite). Detected: $nodeVersion"
}

$gitPath = Find-Cli 'git'
if (-not $gitPath) { throw 'Git for Windows is required but not found in PATH.' }
Write-Host "Git         : $((& git --version).Trim()) ($gitPath)"

Write-Section "2. Local Agent & Remote CLI Detection"
$tools = @(
  @{ Name = 'codex'; Label = 'Codex CLI' },
  @{ Name = 'claude'; Label = 'Claude Code CLI' },
  @{ Name = 'agy'; Label = 'AGY CLI' },
  @{ Name = 'opencode'; Label = 'OpenCode CLI' },
  @{ Name = 'dsh'; Label = 'DeepSeek Harness (dsh)' },
  @{ Name = 'gh'; Label = 'GitHub CLI (gh)' },
  @{ Name = 'glab'; Label = 'GitLab CLI (glab)' },
  @{ Name = 'wt'; Label = 'Windows Terminal (wt)' }
)

foreach ($tool in $tools) {
  $src = Find-Cli $tool.Name
  if ($src) {
    Write-Host ("[FOUND]   {0,-28} -> {1}" -f $tool.Label, $src) -ForegroundColor Green
  } else {
    Write-Host ("[MISSING] {0,-28} (optional / configure custom path in Settings)" -f $tool.Label) -ForegroundColor Yellow
  }
}

Write-Section "3. Install Dependencies & Run Quality Gate"
if (-not (Test-Path (Join-Path $RepoRoot 'node_modules'))) {
  npm ci
  if ($LASTEXITCODE -ne 0) { throw "npm ci failed with exit code $LASTEXITCODE" }
}

npm run build:helper
if ($LASTEXITCODE -ne 0) { throw "npm run build:helper failed with exit code $LASTEXITCODE" }

npm run typecheck
if ($LASTEXITCODE -ne 0) { throw "npm run typecheck failed with exit code $LASTEXITCODE" }

if (-not $SkipTests) {
  npx vitest run tests/windows-compat.test.ts tests/i18n.test.ts tests/public-files.test.ts
  if ($LASTEXITCODE -ne 0) { throw "Windows core Vitest suite failed with exit code $LASTEXITCODE" }

  npm test
  if ($LASTEXITCODE -ne 0) { throw "Full Vitest suite failed with exit code $LASTEXITCODE" }
}

npm run build
if ($LASTEXITCODE -ne 0) { throw "npm run build failed with exit code $LASTEXITCODE" }

npm run notices
if ($LASTEXITCODE -ne 0) { throw "npm run notices failed with exit code $LASTEXITCODE" }

npm run check:public
if ($LASTEXITCODE -ne 0) { throw "npm run check:public failed with exit code $LASTEXITCODE" }

if ($BuildInstaller) {
  Write-Section "4. Build Windows NSIS Installer"
  if ($arch -match 'ARM64') {
    npm run build:win:arm64
  } else {
    npm run build:win:x64
  }
  if ($LASTEXITCODE -ne 0) { throw "NSIS build failed with exit code $LASTEXITCODE" }
}

if ($BuildPortable) {
  Write-Section "5. Build Windows Portable Package (x64)"
  npm run build:win:portable
  if ($LASTEXITCODE -ne 0) { throw "Portable build failed with exit code $LASTEXITCODE" }
}

Write-Section "6. Output Artifacts & Manual Acceptance Checklist"
$distDir = Join-Path $RepoRoot 'dist'
if (Test-Path $distDir) {
  Get-ChildItem $distDir -File | ForEach-Object {
    Write-Host ("Artifact: {0} ({1:N2} MB)" -f $_.FullName, ($_.Length / 1MB)) -ForegroundColor Green
  }
}

Write-Host @"

Manual Verification Checklist on Real Windows 10/11:
  [ ] Install via NSIS Setup exe (custom directory, Desktop & Start Menu shortcuts)
  [ ] Launch CalCode: verify custom title bar + minimize/maximize/close controls, Aero Snap, 125%/150% DPI scaling
  [ ] Register a local Git project with spaces & Chinese characters in path
  [ ] Create a task & run an installed CLI agent (Codex / Claude Code / AGY / OpenCode / DSH):
      verify streaming output, questioning reply, stop/cancel (confirm no orphan processes in Task Manager), retry, manual acceptance
  [ ] Test system tray icon, close-to-tray background notifications, notification click focus, and 'Start on login' toggle
  [ ] Test upgrade installation over an existing version and confirm %APPDATA%\calcode\app-cache.sqlite & settings are preserved
  [ ] Test uninstall and confirm user data in %APPDATA%\calcode is preserved (deleteAppDataOnUninstall=false)
"@
