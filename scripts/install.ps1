<#
.SYNOPSIS
    Depart - Single-script Windows installer (PowerShell 5.1+ / 7+).
    Works both standalone (downloads Depart, portable Node.js 22 LTS if needed, and AI setup)
    and inside an existing Depart folder.
.EXAMPLE
    powershell -NoProfile -ExecutionPolicy Bypass -File .\install.ps1
    powershell -NoProfile -ExecutionPolicy Bypass -File scripts\install.ps1 -Browser
    powershell -NoProfile -ExecutionPolicy Bypass -File scripts\install.ps1 -Terminal
    powershell -NoProfile -ExecutionPolicy Bypass -File scripts\install.ps1 -Yes
#>
param(
    [string]$Dir = '',
    [string]$Ref = '',
    [switch]$Browser,
    [switch]$Terminal,
    [switch]$Start,
    [switch]$NoStart,
    [switch]$Yes,
    [switch]$Reconfigure,
    [switch]$NoDownload,
    [switch]$NoShortcut,
    [switch]$Help
)

$ErrorActionPreference = 'Stop'
[Net.ServicePointManager]::SecurityProtocol = [Net.SecurityProtocolType]::Tls12

if ($Help) {
    Write-Host 'Depart Installer (Windows)'
    Write-Host 'Usage: powershell -NoProfile -ExecutionPolicy Bypass -File install.ps1 [options]'
    Write-Host ''
    Write-Host 'Options:'
    Write-Host '  -Dir PATH     Install location when run standalone (default: %USERPROFILE%\Documents\Depart)'
    Write-Host '  -Ref REF      Branch or tag to download when run standalone (default: main)'
    Write-Host '  -Browser      Finish setup in the guided browser installer (http://127.0.0.1:8000/help#setup)'
    Write-Host '  -Terminal     Finish setup quickly in the terminal (CLI prompts & downloads)'
    Write-Host '  -Start        Launch Depart and open http://127.0.0.1:8000 after setup'
    Write-Host '  -NoStart      Install and configure without launching Depart (terminal mode)'
    Write-Host '  -Yes          Non-interactive mode (accept defaults; ideal for scripts/CI)'
    Write-Host '  -Reconfigure  Re-run setup prompts even if config.local.json already exists'
    Write-Host '  -NoDownload   Skip downloading KoboldCpp / starter story model during setup'
    Write-Host '  -NoShortcut   Do not create a Depart shortcut on the Desktop'
    exit 0
}

if ($Browser -and $Terminal) {
    [Console]::Error.WriteLine('Error: Cannot combine -Browser and -Terminal.')
    exit 2
}
if ($Browser -and $NoStart) {
    [Console]::Error.WriteLine('Error: Cannot combine -Browser and -NoStart (guided browser setup launches Depart locally).')
    exit 2
}

$RepoUrl = 'https://github.com/j2k3k/depart'
if ($env:DEPART_REPO_URL) { $RepoUrl = $env:DEPART_REPO_URL }
$RepoUrl = $RepoUrl.Trim().TrimEnd('/')
if ($RepoUrl -notmatch '^https://[^\s@]+$') {
    [Console]::Error.WriteLine('Error: DEPART_REPO_URL must be an https:// URL without credentials or whitespace.')
    exit 2
}

$GitRef = 'main'
if ($Ref) {
    $GitRef = $Ref
} elseif ($env:DEPART_REF) {
    $GitRef = $env:DEPART_REF
}
$GitRef = $GitRef.Trim()
if ($GitRef -notmatch '^[A-Za-z0-9][A-Za-z0-9._/-]*$' -or $GitRef.Contains('..')) {
    [Console]::Error.WriteLine("Error: Invalid ref '$GitRef'.")
    exit 2
}

$DefaultInstallDir = Join-Path $env:USERPROFILE 'Documents\Depart'
$DirExplicit = $false
if ($env:DEPART_INSTALL_DIR) {
    $DefaultInstallDir = $env:DEPART_INSTALL_DIR
    $DirExplicit = $true
}
$InstallDir = $DefaultInstallDir
if ($Dir) {
    $InstallDir = $Dir
    $DirExplicit = $true
}

$NodeDistBase = 'https://nodejs.org/dist/latest-v22.x'

Write-Host '============================================================' -ForegroundColor Cyan
Write-Host '  Depart - Local Installer (Windows)' -ForegroundColor Cyan
Write-Host '============================================================' -ForegroundColor Cyan

function Invoke-FastDownload {
    param([string]$Uri, [string]$OutFile)
    $prevPref = $ProgressPreference
    try {
        $ProgressPreference = 'SilentlyContinue'
        Invoke-WebRequest -UseBasicParsing -Uri $Uri -OutFile $OutFile
    } finally {
        $ProgressPreference = $prevPref
    }
}

function Test-NodeMajor20 {
    param([string]$Candidate)
    if (-not $Candidate) { return $false }
    if (-not (Test-Path -LiteralPath $Candidate)) { return $false }
    try {
        $major = [int](& $Candidate -p "Number(process.versions.node.split('.')[0])")
        return ($major -ge 20)
    } catch {
        return $false
    }
}

function Test-IsReparsePoint {
    param([string]$Path)
    if (-not $Path) { return $false }
    try {
        return (([System.IO.File]::GetAttributes($Path) -band [System.IO.FileAttributes]::ReparsePoint) -ne 0)
    } catch {
        return $false
    }
}

function Remove-PathSafe {
    param([string]$TargetPath)
    if (-not $TargetPath -or (-not (Test-Path -LiteralPath $TargetPath))) { return }
    if (Test-IsReparsePoint $TargetPath) {
        $attrs = [System.IO.File]::GetAttributes($TargetPath)
        if (($attrs -band [System.IO.FileAttributes]::Directory) -ne 0) {
            [System.IO.Directory]::Delete($TargetPath, $false)
        } else {
            [System.IO.File]::Delete($TargetPath)
        }
        return
    }
    $item = Get-Item -LiteralPath $TargetPath -Force
    if ($item.PSIsContainer) {
        foreach ($child in @(Get-ChildItem -LiteralPath $TargetPath -Force -ErrorAction SilentlyContinue)) {
            Remove-PathSafe $child.FullName
        }
        [System.IO.Directory]::Delete($TargetPath, $false)
    } else {
        if ($item.IsReadOnly) { try { $item.IsReadOnly = $false } catch { } }
        [System.IO.File]::Delete($TargetPath)
    }
}

function Move-DirectorySafe {
    param([string]$Source, [string]$Destination)
    $srcRoot = [System.IO.Path]::GetPathRoot([System.IO.Path]::GetFullPath($Source))
    $dstRoot = [System.IO.Path]::GetPathRoot([System.IO.Path]::GetFullPath($Destination))
    if ($srcRoot -ieq $dstRoot) {
        Move-Item -LiteralPath $Source -Destination $Destination
    } else {
        Copy-Item -LiteralPath $Source -Destination $Destination -Recurse -Force
        Remove-PathSafe $Source
    }
}

function Expand-ZipSafe {
    param([string]$ZipPath, [string]$DestDir)
    [void][System.IO.Directory]::CreateDirectory($DestDir)
    $destFull = [System.IO.Path]::GetFullPath($DestDir).TrimEnd('\', '/') + [System.IO.Path]::DirectorySeparatorChar
    Add-Type -AssemblyName System.IO.Compression.FileSystem -ErrorAction SilentlyContinue
    $zip = [System.IO.Compression.ZipFile]::OpenRead($ZipPath)
    try {
        foreach ($entry in $zip.Entries) {
            $rel = $entry.FullName -replace '/', [System.IO.Path]::DirectorySeparatorChar
            if ([System.IO.Path]::IsPathRooted($rel)) {
                throw "Archive contains an absolute path: $($entry.FullName)"
            }
            $targetPath = [System.IO.Path]::GetFullPath((Join-Path $DestDir $rel))
            if (-not $targetPath.StartsWith($destFull, [System.StringComparison]::OrdinalIgnoreCase)) {
                throw "Archive entry escapes destination folder: $($entry.FullName)"
            }
            if ($entry.FullName.EndsWith('/') -or $entry.FullName.EndsWith('\')) {
                [void][System.IO.Directory]::CreateDirectory($targetPath)
            } else {
                $parent = Split-Path -Parent $targetPath
                if ($parent) { [void][System.IO.Directory]::CreateDirectory($parent) }
                [System.IO.Compression.ZipFileExtensions]::ExtractToFile($entry, $targetPath, $true)
            }
        }
    } finally {
        $zip.Dispose()
    }
}

# Detect whether we are already inside a Depart folder or running standalone.
$AppDir = $null
$Standalone = $false
if ($PSScriptRoot) {
    $parentDir = Split-Path -Parent $PSScriptRoot
    if ($parentDir) {
        if ((Test-Path -LiteralPath (Join-Path $parentDir 'package.json')) -and (Test-Path -LiteralPath (Join-Path $parentDir 'bin\depart.mjs'))) {
            $AppDir = (Resolve-Path -LiteralPath $parentDir).Path
        }
    }
}
if (-not $AppDir) {
    $cwd = (Get-Location).Path
    if ((Test-Path -LiteralPath (Join-Path $cwd 'package.json')) -and (Test-Path -LiteralPath (Join-Path $cwd 'bin\depart.mjs'))) {
        $AppDir = $cwd
    } else {
        $AppDir = $InstallDir
        $Standalone = $true
    }
}

$TempWork = Join-Path ([System.IO.Path]::GetTempPath()) ('depart-install-' + [System.Guid]::NewGuid().ToString('N'))

try {
    $stdioRedirected = $false
    try {
        $stdioRedirected = [Console]::IsInputRedirected -or [Console]::IsOutputRedirected
    } catch {
        $stdioRedirected = $true
    }

    if ($Standalone) {
        if ((-not $Yes) -and (-not $stdioRedirected) -and (-not $DirExplicit)) {
            $chosenDir = Read-Host "Install folder [default: $AppDir]"
            if ($chosenDir) {
                $chosenDir = $chosenDir.Trim().Trim('"').Trim("'")
                if ($chosenDir -eq '~') {
                    $chosenDir = $env:USERPROFILE
                } elseif ($chosenDir.StartsWith('~\') -or $chosenDir.StartsWith('~/')) {
                    $chosenDir = Join-Path $env:USERPROFILE $chosenDir.Substring(2)
                }
                if ($chosenDir) { $AppDir = $chosenDir }
            }
        }
        $AppDirFull = [System.IO.Path]::GetFullPath($AppDir)
        $normAppTarget = $AppDirFull.TrimEnd('\', '/')
        $normHomeTarget = [System.IO.Path]::GetFullPath($env:USERPROFILE).TrimEnd('\', '/')
        $normDriveRoot = [System.IO.Path]::GetPathRoot($AppDirFull).TrimEnd('\', '/')
        if (($normAppTarget -ieq $normHomeTarget) -or ($normAppTarget -ieq $normDriveRoot)) {
            throw "Refusing to install directly into '$AppDirFull'. Choose a dedicated subfolder (e.g. '$(Join-Path $env:USERPROFILE 'Documents\Depart')')."
        }
        $AppDir = $AppDirFull
        if (Test-Path -LiteralPath $AppDir) {
            if ((Test-IsReparsePoint $AppDir) -or (-not (Test-Path -LiteralPath $AppDir -PathType Container))) {
                throw "Refusing to install into '$AppDir' because it is a file or symlink."
            }
        }
        Write-Host "1/5 Downloading Depart into $AppDir..."
        [void][System.IO.Directory]::CreateDirectory($TempWork)
        $zipPath = Join-Path $TempWork 'depart.zip'
        $extractRoot = Join-Path $TempWork 'extract'
        $archiveUrl = "$RepoUrl/archive/$GitRef.zip"
        Invoke-FastDownload -Uri $archiveUrl -OutFile $zipPath
        Expand-ZipSafe -ZipPath $zipPath -DestDir $extractRoot

        $srcDir = $null
        foreach ($sub in (Get-ChildItem -LiteralPath $extractRoot -Directory)) {
            if ((Test-Path -LiteralPath (Join-Path $sub.FullName 'package.json') -PathType Leaf) -and (Test-Path -LiteralPath (Join-Path $sub.FullName 'bin\depart.mjs') -PathType Leaf)) {
                $srcDir = $sub.FullName
                break
            }
        }
        if (-not $srcDir) {
            throw 'Downloaded archive did not contain a valid Depart project.'
        }

        if (-not (Test-Path -LiteralPath $AppDir)) {
            $parentTarget = Split-Path -Parent $AppDir
            if ($parentTarget) {
                [void][System.IO.Directory]::CreateDirectory($parentTarget)
            }
            Move-DirectorySafe -Source $srcDir -Destination $AppDir
        } else {
            $isDepartDir = $false
            $existingPkg = Join-Path $AppDir 'package.json'
            $existingCli = Join-Path $AppDir 'bin\depart.mjs'
            if ((Test-Path -LiteralPath $existingPkg -PathType Leaf) -and (Test-Path -LiteralPath $existingCli -PathType Leaf) `
                -and (-not (Test-IsReparsePoint $existingPkg)) -and (-not (Test-IsReparsePoint $existingCli))) {
                try {
                    $parsedPkg = Get-Content -LiteralPath $existingPkg -Raw | ConvertFrom-Json
                    if ($parsedPkg -and $parsedPkg.name -eq 'depart') { $isDepartDir = $true }
                } catch { $isDepartDir = $false }
            }
            $existingEntries = @(Get-ChildItem -LiteralPath $AppDir -Force)
            $isEmptyDir = ($existingEntries.Count -eq 0)
            $keptNames = @(
                'models', 'data', 'data.noindex', 'backups', 'tts', '.depart-tts.noindex',
                'config.local.json', 'config.json', 'config.yaml',
                'install.ps1', 'install.sh', 'install_depart.bat',
                'uninstall.ps1', 'uninstall.sh', 'uninstall_depart.bat', 'uninstall_depart.command', 'uninstall_depart.sh',
                '.git', '.localized', '.ds_store', 'thumbs.db', 'desktop.ini'
            )
            $isKeptDepartDir = (-not $isEmptyDir) -and (@($existingEntries | Where-Object { $keptNames -notcontains $_.Name.ToLowerInvariant() }).Count -eq 0)
            if ((-not $isDepartDir) -and (-not $isEmptyDir) -and (-not $isKeptDepartDir)) {
                throw "Refusing to overwrite non-empty folder '$AppDir' that does not look like an existing Depart install. Choose an empty folder or a new subfolder (e.g. '$(Join-Path $AppDir 'Depart')')."
            }
            if ($isDepartDir) {
                Write-Host '    Updating existing install (preserving your stories, models, and config)...'
            } elseif ($isKeptDepartDir) {
                Write-Host '    Installing into folder (preserving any existing models, stories, and config)...'
            }
            $appDirs = @('bin', 'docs', 'examples', 'scripts', 'server', 'shared', 'tests', 'web')
            foreach ($dirName in $appDirs) {
                $s = Join-Path $srcDir $dirName
                $d = Join-Path $AppDir $dirName
                if (Test-Path -LiteralPath $s) {
                    if (Test-Path -LiteralPath $d) { Remove-PathSafe $d }
                    Copy-Item -LiteralPath $s -Destination $d -Recurse -Force
                }
            }
            $appFiles = @('package.json', 'package-lock.json', 'config.example.json', 'README.md', 'SECURITY.md', 'LICENSE', 'THIRD_PARTY_LICENSES.md', '.gitignore')
            foreach ($fileName in $appFiles) {
                $s = Join-Path $srcDir $fileName
                $d = Join-Path $AppDir $fileName
                if (Test-Path -LiteralPath $s) {
                    if (Test-Path -LiteralPath $d) { Remove-PathSafe $d }
                    Copy-Item -LiteralPath $s -Destination $d -Force
                }
            }
        }
    } else {
        Write-Host "1/5 Using Depart folder: $AppDir"
    }

    Set-Location -LiteralPath $AppDir
    $AppDir = (Get-Location).Path

    # Locate Node.js 20+ or download portable SHA-256-verified Node.js 22 LTS into .runtime\node
    $nodeExe = $null
    $candidates = @()
    if ($env:DEPART_NODE) { $candidates += $env:DEPART_NODE }
    $candidates += (Join-Path $AppDir '.runtime\node\node.exe')
    $nodeCmd = Get-Command node -ErrorAction SilentlyContinue
    if ($nodeCmd) { $candidates += $nodeCmd.Source }
    if ($env:ProgramFiles) { $candidates += (Join-Path $env:ProgramFiles 'nodejs\node.exe') }
    if (${env:ProgramFiles(x86)}) { $candidates += (Join-Path ${env:ProgramFiles(x86)} 'nodejs\node.exe') }

    foreach ($cand in $candidates) {
        if (Test-NodeMajor20 -Candidate $cand) {
            $nodeExe = $cand
            break
        }
    }

    if (-not $nodeExe) {
        Write-Host '2/5 Installing local Node.js 22 LTS runtime (verified via SHA-256)...'
        if (-not (Test-Path -LiteralPath $TempWork)) {
            New-Item -ItemType Directory -Path $TempWork -Force | Out-Null
        }

        $nodeArch = 'x64'
        if ($env:PROCESSOR_ARCHITECTURE -eq 'ARM64' -or $env:PROCESSOR_ARCHITEW6432 -eq 'ARM64') {
            $nodeArch = 'arm64'
        }

        $shasumsPath = Join-Path $TempWork 'SHASUMS256.txt'
        Invoke-FastDownload -Uri "$NodeDistBase/SHASUMS256.txt" -OutFile $shasumsPath
        $pattern = "node-v22\..*-win-$nodeArch\.zip$"
        $matchLine = Get-Content -LiteralPath $shasumsPath | Where-Object { $_ -match $pattern } | Select-Object -First 1
        if (-not $matchLine) {
            throw "Could not find Node.js 22 LTS zip for win-$nodeArch."
        }
        $parts = ($matchLine -split '\s+') | Where-Object { $_ }
        $expectedSha = $parts[0].ToLowerInvariant()
        $nodeZipName = $parts[1]

        $nodeZipPath = Join-Path $TempWork $nodeZipName
        Invoke-FastDownload -Uri "$NodeDistBase/$nodeZipName" -OutFile $nodeZipPath

        $actualSha = (Get-FileHash -LiteralPath $nodeZipPath -Algorithm SHA256).Hash.ToLowerInvariant()
        if ($actualSha -ne $expectedSha) {
            throw "Node.js SHA-256 verification failed. Expected $expectedSha, got $actualSha."
        }

        $nodeStage = Join-Path $TempWork 'node-stage'
        Expand-ZipSafe -ZipPath $nodeZipPath -DestDir $nodeStage
        $nodeExtracted = Get-ChildItem -LiteralPath $nodeStage -Directory | Where-Object {
            Test-Path -LiteralPath (Join-Path $_.FullName 'node.exe') -PathType Leaf
        } | Select-Object -First 1
        if (-not $nodeExtracted) {
            throw 'Extracted Node.js archive did not contain node.exe.'
        }

        $runtimeDir = Join-Path $AppDir '.runtime'
        $nodeTarget = Join-Path $runtimeDir 'node'
        [void][System.IO.Directory]::CreateDirectory($runtimeDir)
        if (Test-Path -LiteralPath $nodeTarget) {
            Remove-PathSafe $nodeTarget
        }
        Move-DirectorySafe -Source $nodeExtracted.FullName -Destination $nodeTarget
        $nodeExe = Join-Path $nodeTarget 'node.exe'
        $nodeVer = & $nodeExe -v
        Write-Host "    Installed local Node.js $nodeVer in $nodeTarget"
    } else {
        $nodeVer = & $nodeExe -v
        Write-Host "2/5 Using Node.js $nodeVer ($nodeExe)"
    }

    $nodeDir = Split-Path -Parent $nodeExe
    $env:PATH = "$nodeDir;$env:PATH"

    $npmExe = Join-Path $nodeDir 'npm.cmd'
    if (-not (Test-Path -LiteralPath $npmExe)) {
        $npmCmd = Get-Command npm -ErrorAction SilentlyContinue
        if ($npmCmd) { $npmExe = $npmCmd.Source }
    }
    if (-not $npmExe -or (-not (Test-Path -LiteralPath $npmExe))) {
        throw 'npm was not found alongside Node.js.'
    }

    Write-Host '3/5 Installing Depart dependencies...'
    if (Test-Path -LiteralPath 'package-lock.json') {
        & $npmExe ci --no-fund
    } else {
        & $npmExe install --no-fund
    }
    if ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE }

    if (-not (Test-Path -LiteralPath 'models')) {
        [void][System.IO.Directory]::CreateDirectory((Join-Path $AppDir 'models'))
    }

    # Place a double-clickable uninstaller directly in the Depart root directory.
    $uninstSrc = Join-Path $AppDir 'scripts\Uninstall_Depart.bat'
    $uninstDst = Join-Path $AppDir 'Uninstall_Depart.bat'
    if (Test-Path -LiteralPath $uninstSrc -PathType Leaf) {
        if (Test-Path -LiteralPath $uninstDst) {
            Remove-PathSafe $uninstDst
        }
        Copy-Item -LiteralPath $uninstSrc -Destination $uninstDst -Force
        Write-Host "Placed uninstaller: $uninstDst"
    }

    $SetupMode = 'terminal'
    if ($Browser) {
        $SetupMode = 'browser'
    } elseif ((-not $Terminal) -and (-not $Yes) -and (-not $stdioRedirected) -and (-not $NoStart)) {
        Write-Host ''
        Write-Host 'How would you like to finish setup?' -ForegroundColor Cyan
        Write-Host '  [1] Guided browser installation (Recommended - visual step-by-step setup in your browser)'
        Write-Host '  [2] Quick terminal installation (configure and download AI models right here)'
        $rawChoice = Read-Host 'Choose [1/2, default 1]'
        $modeChoice = if ($null -ne $rawChoice) { $rawChoice.Trim().ToLowerInvariant() } else { '' }
        if ($modeChoice -eq '2' -or $modeChoice -eq 't' -or $modeChoice -eq 'terminal') {
            $SetupMode = 'terminal'
        } else {
            $SetupMode = 'browser'
        }
    }

    if ($SetupMode -eq 'browser') {
        Write-Host '4/5 Preparing Depart for guided browser setup...'
        & $nodeExe bin\depart.mjs setup --yes --no-download
        if ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE }
    } else {
        Write-Host '4/5 Running Depart terminal setup...'
        $setupArgs = @('bin\depart.mjs', 'setup')
        if ($Yes -or $stdioRedirected) { $setupArgs += '--yes' }
        if ($Reconfigure) { $setupArgs += '--reconfigure' }
        if ($NoDownload) { $setupArgs += '--no-download' }
        & $nodeExe @setupArgs
        if ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE }

        Write-Host '5/5 Running environment check...'
        & $nodeExe bin\depart.mjs doctor
    }

    if ((-not $NoShortcut) -and (-not $Yes) -and (-not $stdioRedirected)) {
        try {
            $desktopDir = [Environment]::GetFolderPath('Desktop')
            if ($desktopDir -and (Test-Path -LiteralPath $desktopDir)) {
                $lnkPath = Join-Path $desktopDir 'Depart.lnk'
                $wsh = New-Object -ComObject WScript.Shell
                $sc = $wsh.CreateShortcut($lnkPath)
                $sc.TargetPath = Join-Path $AppDir 'scripts\Start_Depart.bat'
                $sc.WorkingDirectory = $AppDir
                $icoPath = Join-Path $AppDir 'web\icons\depart.ico'
                if (-not (Test-Path -LiteralPath $icoPath)) {
                    $icoPath = Join-Path $AppDir 'web\favicon.ico'
                }
                if (Test-Path -LiteralPath $icoPath) {
                    $sc.IconLocation = "$icoPath,0"
                }
                $sc.Description = 'Start Depart'
                $sc.Save()
                Write-Host "Created Desktop shortcut: $lnkPath" -ForegroundColor Green
            }
        } catch {
            Write-Host "Note: Could not create Desktop shortcut ($($_.Exception.Message))" -ForegroundColor Yellow
        }
    }

    $shouldStart = $false
    if ($SetupMode -eq 'browser' -or $Start) {
        $shouldStart = $true
    } elseif ((-not $NoStart) -and (-not $Yes) -and (-not $stdioRedirected)) {
        $shouldStart = $true
    }

    if ($shouldStart) {
        Write-Host ''
        if ($SetupMode -eq 'browser') {
            Write-Host '5/5 Opening Guided Setup in your browser...' -ForegroundColor Green
            & $nodeExe bin\depart.mjs start --restart --open --setup
        } else {
            Write-Host 'Launching Depart in your browser...' -ForegroundColor Green
            & $nodeExe bin\depart.mjs start --restart --open
        }
    }
} finally {
    if (Test-Path -LiteralPath $TempWork) {
        Remove-Item -LiteralPath $TempWork -Recurse -Force -ErrorAction SilentlyContinue
    }
}
