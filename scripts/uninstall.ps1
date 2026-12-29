<#
.SYNOPSIS
    Depart - Safe Windows uninstaller (PowerShell 5.1+ / 7+).
    By default keeps your stories (data*, backups/) and downloaded AI models (models/)
    unless you explicitly choose to remove them or pass -All.
.EXAMPLE
    powershell -NoProfile -ExecutionPolicy Bypass -File scripts\uninstall.ps1
    powershell -NoProfile -ExecutionPolicy Bypass -File scripts\uninstall.ps1 -KeepModels -Yes
    powershell -NoProfile -ExecutionPolicy Bypass -File scripts\uninstall.ps1 -All
#>
param(
    [string]$Dir = '',
    [switch]$KeepModels,
    [switch]$KeepData,
    [switch]$All,
    [switch]$Yes,
    [switch]$Help
)

$ErrorActionPreference = 'Stop'

function Test-IsReparsePoint {
    param([string]$Path)
    if (-not $Path) { return $false }
    try {
        $attrs = [System.IO.File]::GetAttributes($Path)
        return (($attrs -band [System.IO.FileAttributes]::ReparsePoint) -ne 0)
    } catch {
        return $false
    }
}

$deleteWarnings = New-Object System.Collections.Generic.List[string]

function Remove-PathSafe {
    param([string]$TargetPath)
    if (-not $TargetPath) { return }
    if (-not (Test-Path -LiteralPath $TargetPath)) { return }
    try {
        if (Test-IsReparsePoint $TargetPath) {
            $attrs = [System.IO.File]::GetAttributes($TargetPath)
            if (($attrs -band [System.IO.FileAttributes]::Directory) -ne 0) {
                [System.IO.Directory]::Delete($TargetPath, $false)
            } else {
                [System.IO.File]::Delete($TargetPath)
            }
            return
        }
        $item = Get-Item -LiteralPath $TargetPath -Force -ErrorAction Stop
        if ($item.PSIsContainer) {
            foreach ($child in @(Get-ChildItem -LiteralPath $TargetPath -Force -ErrorAction SilentlyContinue)) {
                Remove-PathSafe $child.FullName
            }
            [System.IO.Directory]::Delete($TargetPath, $false)
        } else {
            if ($item.IsReadOnly) {
                try { $item.IsReadOnly = $false } catch { }
            }
            [System.IO.File]::Delete($TargetPath)
        }
    } catch {
        $deleteWarnings.Add("Could not remove $TargetPath ($($_.Exception.Message))")
    }
}

function Stop-ScopedProcess {
    param([int]$ProcessId, [string]$AppPrefix)
    if ($ProcessId -le 0 -or $ProcessId -eq $PID) { return }
    try {
        $proc = Get-Process -Id $ProcessId -ErrorAction SilentlyContinue
        if (-not $proc) { return }
        $cmdLine = ''
        $exePath = ''
        try { $exePath = $proc.Path } catch { }
        try {
            $wmi = Get-CimInstance Win32_Process -Filter "ProcessId = $ProcessId" -ErrorAction SilentlyContinue
            if ($wmi -and $wmi.CommandLine) { $cmdLine = [string]$wmi.CommandLine }
        } catch { }
        $belongs = ($exePath -and $exePath.StartsWith($AppPrefix, [System.StringComparison]::OrdinalIgnoreCase)) `
            -or ($cmdLine -and ($cmdLine.IndexOf($AppPrefix, [System.StringComparison]::OrdinalIgnoreCase) -ge 0))
        if ($belongs) {
            Write-Host "Stopping $($proc.ProcessName) (PID $ProcessId)..."
            Stop-Process -Id $ProcessId -Force -ErrorAction SilentlyContinue
            Wait-Process -Id $ProcessId -Timeout 5 -ErrorAction SilentlyContinue
        }
    } catch { }
}

$stdioRedirected = $false
try {
    $stdioRedirected = [Console]::IsInputRedirected -or [Console]::IsOutputRedirected
} catch {
    $stdioRedirected = $true
}

$shouldPause = ($env:DEPART_PAUSE_EXIT -eq '1') -and (-not $Yes) -and (-not $Help) -and (-not $stdioRedirected)
$exitCode = 0

try {
    if ($Help) {
        Write-Host 'Depart Uninstaller (Windows)'
        Write-Host 'Usage: powershell -NoProfile -ExecutionPolicy Bypass -File scripts\uninstall.ps1 [options]'
        Write-Host ''
        Write-Host 'Options:'
        Write-Host '  -Dir PATH     Depart folder to uninstall (default: auto-detected from script location)'
        Write-Host '  -KeepModels   Keep downloaded models (models\, tts\) without prompting'
        Write-Host '  -KeepData     Keep stories, cards, and backups (data*, backups\) without prompting'
        Write-Host '  -All          Remove everything including stories, backups, config, and models'
        Write-Host '  -Yes          Non-interactive mode (keeps models and stories unless -All is also passed)'
        return
    }

    $targetDir = $Dir
    if (-not $targetDir -and $env:DEPART_DEFAULT_DIR) {
        $targetDir = $env:DEPART_DEFAULT_DIR
    }
    if (-not $targetDir) {
        $candidates = @()
        if ($PSScriptRoot) {
            $candidates += $PSScriptRoot
            $parent = Split-Path -Parent $PSScriptRoot
            if ($parent) { $candidates += $parent }
        }
        $candidates += (Get-Location).Path
        $candidates += (Join-Path $env:USERPROFILE 'Documents\Depart')
        $candidates += (Join-Path $env:USERPROFILE 'Depart')

        foreach ($cand in $candidates) {
            if ($cand -and (Test-Path -LiteralPath (Join-Path $cand 'package.json') -PathType Leaf) -and (Test-Path -LiteralPath (Join-Path $cand 'bin\depart.mjs') -PathType Leaf)) {
                $targetDir = $cand
                break
            }
        }
    }

    if (-not $targetDir) {
        Write-Host 'Error: Could not find a Depart installation. Pass -Dir PATH.' -ForegroundColor Red
        $exitCode = 1
        return
    }
    if (-not (Test-Path -LiteralPath $targetDir -PathType Container)) {
        Write-Host "Error: Directory does not exist: $targetDir" -ForegroundColor Red
        $exitCode = 1
        return
    }
    if (Test-IsReparsePoint $targetDir) {
        Write-Host "Error: Refusing to uninstall through symlink or junction: $targetDir" -ForegroundColor Red
        $exitCode = 1
        return
    }

    $AppDir = (Resolve-Path -LiteralPath $targetDir).Path
    $pkgPath = Join-Path $AppDir 'package.json'
    $cliPath = Join-Path $AppDir 'bin\depart.mjs'
    $pkgValid = $false
    if ((Test-Path -LiteralPath $pkgPath -PathType Leaf) -and (Test-Path -LiteralPath $cliPath -PathType Leaf) `
        -and (-not (Test-IsReparsePoint $pkgPath)) -and (-not (Test-IsReparsePoint $cliPath))) {
        try {
            $pkgObj = Get-Content -LiteralPath $pkgPath -Raw | ConvertFrom-Json
            if ($pkgObj -and $pkgObj.name -eq 'depart') { $pkgValid = $true }
        } catch {
            $pkgValid = $false
        }
    }

    # Safety guard: refuse to touch drive roots, user profile root, or non-Depart folders.
    $driveRoot = [System.IO.Path]::GetPathRoot($AppDir)
    $normApp = $AppDir.TrimEnd('\', '/')
    $normHome = (Resolve-Path -LiteralPath $env:USERPROFILE).Path.TrimEnd('\', '/')
    $normRoot = $driveRoot.TrimEnd('\', '/')
    if ((-not $pkgValid) -or ($normApp -ieq $normHome) -or ($normApp -ieq $normRoot)) {
        Write-Host "Error: Refusing to uninstall - $AppDir does not look like a Depart installation." -ForegroundColor Red
        $exitCode = 1
        return
    }
    $appPrefix = "$normApp\"

    Write-Host '============================================================' -ForegroundColor Cyan
    Write-Host '  Depart - Local Uninstaller (Windows)' -ForegroundColor Cyan
    Write-Host '============================================================' -ForegroundColor Cyan
    Write-Host "Target folder: $AppDir"

    $removeModels = 'ask'
    $removeData = 'ask'
    $removeConfig = 'ask'

    if ($All) {
        $removeModels = 'yes'
        $removeData = 'yes'
        $removeConfig = 'yes'
    }
    if ($KeepModels) { $removeModels = 'no' }
    if ($KeepData) { $removeData = 'no' }

    function Read-YesNo {
        param([string]$Prompt, [bool]$DefaultYes = $true)
        $ans = Read-Host "$Prompt $(if ($DefaultYes) { '[Y/n]' } else { '[y/N]' })"
        if ($DefaultYes) { return ($ans -notmatch '^(?i)n(?:o)?$') }
        return ($ans -match '^(?i)y(?:es)?$')
    }

    if ($Yes -or $stdioRedirected) {
        if ($removeModels -eq 'ask') { $removeModels = 'no' }
        if ($removeData -eq 'ask') { $removeData = 'no' }
        if ($removeConfig -eq 'ask') { $removeConfig = 'yes' }
    } else {
        if (Test-Path -LiteralPath (Join-Path $AppDir '.git')) {
            Write-Host ''
            Write-Host 'Warning: This folder contains a .git repository.' -ForegroundColor Yellow
        }

        if ($removeModels -eq 'ask') {
            $removeModels = 'yes'
            if ((Test-Path -LiteralPath (Join-Path $AppDir 'models')) -or (Test-Path -LiteralPath (Join-Path $AppDir 'tts')) -or (Test-Path -LiteralPath (Join-Path $AppDir '.depart-tts.noindex'))) {
                if (Read-YesNo 'Keep your downloaded .gguf / image models (models\, tts\)?' $true) { $removeModels = 'no' }
            }
        }

        if ($removeData -eq 'ask') {
            $removeData = 'yes'
            if ((Test-Path -LiteralPath (Join-Path $AppDir 'data')) -or (Test-Path -LiteralPath (Join-Path $AppDir 'data.noindex')) -or (Test-Path -LiteralPath (Join-Path $AppDir 'backups'))) {
                if (Read-YesNo 'Keep your stories, cards, and backups (data*, backups\)?' $true) { $removeData = 'no' }
            }
        }

        if ($removeConfig -eq 'ask') {
            $removeConfig = 'yes'
            if ((Test-Path -LiteralPath (Join-Path $AppDir 'config.local.json')) -or (Test-Path -LiteralPath (Join-Path $AppDir 'config.json'))) {
                if (Read-YesNo 'Keep your local config (config.local.json)?' $false) { $removeConfig = 'no' }
            }
        }

        Write-Host ''
        Write-Host 'Summary:'
        Write-Host '  Remove app files, dependencies, and bundled runtime (.runtime\, node_modules\)'
        if ($removeConfig -eq 'yes') { Write-Host '  Remove config.local.json / config.json' } else { Write-Host '  Keep   config.local.json / config.json' }
        if ($removeModels -eq 'yes') { Write-Host '  Remove models\, tts\, and .depart-tts.noindex\' } else { Write-Host '  Keep   your models in models\, tts\, and .depart-tts.noindex\ (cleaning KoboldCpp runtime & temp files)' }
        if ($removeData -eq 'yes') { Write-Host '  Remove data\, data.noindex\, and backups\' } else { Write-Host '  Keep   data\, data.noindex\, and backups\' }
        Write-Host ''
        if (-not (Read-YesNo 'Proceed with uninstall?' $false)) {
            Write-Host 'Uninstall cancelled.'
            return
        }
    }

    # Move CWD outside AppDir before removing files so Windows does not hold a directory lock.
    Set-Location -LiteralPath ([System.IO.Path]::GetTempPath())

    # 1. Stop Depart safely via PID metadata (never executes untrusted code from target folder)
    Write-Host 'Stopping Depart if running...'
    foreach ($pidRel in @('data\.depart.pid.json', 'data.noindex\.depart.pid.json', '.depart.pid.json')) {
        $pidFile = Join-Path $AppDir $pidRel
        if ((Test-Path -LiteralPath $pidFile -PathType Leaf) -and (-not (Test-IsReparsePoint $pidFile))) {
            try {
                $pidData = Get-Content -LiteralPath $pidFile -Raw | ConvertFrom-Json
                if ($pidData -and $pidData.pid) {
                    Stop-ScopedProcess -ProcessId ([int]$pidData.pid) -AppPrefix $appPrefix
                }
                if ($pidData -and $pidData.gatePid) {
                    Stop-ScopedProcess -ProcessId ([int]$pidData.gatePid) -AppPrefix $appPrefix
                }
            } catch { }
        }
    }

    # Stop any koboldcpp process running strictly from inside this Depart folder so locks release cleanly.
    try {
        $kcppProcs = Get-Process -ErrorAction SilentlyContinue | Where-Object { $_.ProcessName -like 'koboldcpp*' }
        foreach ($proc in $kcppProcs) {
            $pPath = $null
            try { $pPath = $proc.Path } catch { }
            if ($pPath -and $pPath.StartsWith($appPrefix, [System.StringComparison]::OrdinalIgnoreCase)) {
                Write-Host "Stopping $($proc.ProcessName) (PID $($proc.Id))..."
                Stop-Process -Id $proc.Id -Force -ErrorAction SilentlyContinue
                Wait-Process -Id $proc.Id -Timeout 5 -ErrorAction SilentlyContinue
            }
        }
    } catch { }

    # 2. Remove Desktop shortcut if it points to this Depart install
    try {
        $desktopDir = [Environment]::GetFolderPath('Desktop')
        if ($desktopDir) {
            $lnkPath = Join-Path $desktopDir 'Depart.lnk'
            if (Test-Path -LiteralPath $lnkPath -PathType Leaf) {
                $wsh = New-Object -ComObject WScript.Shell
                $sc = $wsh.CreateShortcut($lnkPath)
                $scTarget = if ($sc.TargetPath) { $sc.TargetPath.TrimEnd('\', '/') } else { '' }
                $scWork = if ($sc.WorkingDirectory) { $sc.WorkingDirectory.TrimEnd('\', '/') } else { '' }
                if (($scWork -ieq $normApp) -or $scTarget.StartsWith($appPrefix, [System.StringComparison]::OrdinalIgnoreCase)) {
                    Remove-PathSafe $lnkPath
                    Write-Host "Removed Desktop shortcut: $lnkPath"
                }
            }
        }
    } catch { }

    # 3. Remove Depart application files, dependencies, and bundled runtime (reparse-point safe)
    Write-Host 'Removing Depart application files...'
    $appDirs = @('addons', 'bin', 'docs', 'examples', 'scripts', 'server', 'shared', 'tests', 'web', 'node_modules', '.runtime', 'dist', 'coverage', 'output', 'logs')
    foreach ($d in $appDirs) {
        Remove-PathSafe (Join-Path $AppDir $d)
    }
    $appFiles = @('package.json', 'package-lock.json', 'config.example.json', 'README.md', 'SECURITY.md', 'LICENSE', 'THIRD_PARTY_LICENSES.md', '.gitignore', '.depart.pid.json', '.depart-install.json', 'Uninstall_Depart.bat', 'Uninstall_Depart.command', 'Uninstall_Depart.sh')
    foreach ($f in $appFiles) {
        Remove-PathSafe (Join-Path $AppDir $f)
    }
    foreach ($tmpUpd in @(Get-ChildItem -LiteralPath $AppDir -Filter '.depart-update-tmp-*' -Force -ErrorAction SilentlyContinue) + @(Get-ChildItem -LiteralPath $AppDir -Filter '.depart-addon-tmp-*' -Force -ErrorAction SilentlyContinue)) {
        Remove-PathSafe $tmpUpd.FullName
    }

    if ($removeConfig -eq 'yes') {
        Remove-PathSafe (Join-Path $AppDir 'config.local.json')
        Remove-PathSafe (Join-Path $AppDir 'config.json')
        Remove-PathSafe (Join-Path $AppDir 'config.yaml')
    }

    if ($removeModels -eq 'yes') {
        Remove-PathSafe (Join-Path $AppDir 'models')
        Remove-PathSafe (Join-Path $AppDir 'tts')
        Remove-PathSafe (Join-Path $AppDir '.depart-tts.noindex')
    } else {
        # Always clean Depart-generated runtime state, secrets, temp files, and engine binaries from real models\.
        $modelsPath = Join-Path $AppDir 'models'
        if ((Test-Path -LiteralPath $modelsPath -PathType Container) -and (-not (Test-IsReparsePoint $modelsPath))) {
            $runtimeItems = @(
                'kcpp-admin',
                'kcpp-tmp',
                '.kcpp-password',
                '.kcpp-admin-password',
                'koboldcpp.exe',
                'koboldcpp-nocuda.exe',
                'koboldcpp_nocuda.exe',
                'koboldcpp_cu12.exe',
                'koboldcpp_cu13.exe',
                'koboldcpp_rocm.exe',
                'koboldcpp-oldpc.exe',
                'koboldcpp_oldcpu.exe'
            )
            foreach ($item in $runtimeItems) {
                Remove-PathSafe (Join-Path $modelsPath $item)
            }
            foreach ($kcpps in @(Get-ChildItem -LiteralPath $modelsPath -Filter 'depart-*.kcpps' -Force -ErrorAction SilentlyContinue)) {
                Remove-PathSafe $kcpps.FullName
            }
            $leftInModels = @(Get-ChildItem -LiteralPath $modelsPath -Force -ErrorAction SilentlyContinue)
            if ($leftInModels.Count -eq 0) {
                Remove-PathSafe $modelsPath
            }
        }
    }

    if ($removeData -eq 'yes') {
        Remove-PathSafe (Join-Path $AppDir 'data')
        Remove-PathSafe (Join-Path $AppDir 'data.noindex')
        Remove-PathSafe (Join-Path $AppDir 'backups')
    }

    # Remove the root folder if it is now empty (and not a .git repo)
    if ((-not (Test-Path -LiteralPath (Join-Path $AppDir '.git'))) -and (Test-Path -LiteralPath $AppDir -PathType Container)) {
        $remaining = @(Get-ChildItem -LiteralPath $AppDir -Force -ErrorAction SilentlyContinue)
        if ($remaining.Count -eq 0) {
            Remove-PathSafe $AppDir
        }
    }

    Write-Host ''
    if ($deleteWarnings.Count -gt 0) {
        Write-Host 'Depart uninstall completed with warnings (some files were still in use):' -ForegroundColor Yellow
        foreach ($w in $deleteWarnings) {
            Write-Host "  - $w" -ForegroundColor Yellow
        }
    } else {
        Write-Host 'Depart has been uninstalled.' -ForegroundColor Green
    }

    $keptModels = Join-Path $AppDir 'models'
    $keptDataNoIndex = Join-Path $AppDir 'data.noindex'
    $keptData = Join-Path $AppDir 'data'
    if (($removeModels -eq 'no') -and (Test-Path -LiteralPath $keptModels)) {
        Write-Host "  Kept models : $keptModels"
        Write-Host '  Tip: On reinstall, point Step 1 (Advanced -> Models folder) at that folder - or reinstall into the same Depart folder.'
    }
    if ($removeData -eq 'no') {
        if (Test-Path -LiteralPath $keptDataNoIndex) {
            Write-Host "  Kept stories: $keptDataNoIndex"
        } elseif (Test-Path -LiteralPath $keptData) {
            Write-Host "  Kept stories: $keptData"
        }
    }
} finally {
    if ($env:DEPART_DELETE_SELF -eq '1' -and $PSCommandPath) {
        try {
            $selfDir = Split-Path -Parent $PSCommandPath
            Remove-Item -LiteralPath $PSCommandPath -Force -ErrorAction SilentlyContinue
            if ($selfDir -and ((Split-Path -Leaf $selfDir) -like 'depart-uninstall-*')) {
                $left = @(Get-ChildItem -LiteralPath $selfDir -Force -ErrorAction SilentlyContinue)
                if ($left.Count -eq 0) {
                    Remove-Item -LiteralPath $selfDir -Force -ErrorAction SilentlyContinue
                }
            }
        } catch { }
    }
    if ($shouldPause) {
        Write-Host ''
        try { [void](Read-Host 'Press Enter to close') } catch { }
    }
}

if ($exitCode -ne 0) { exit $exitCode }
