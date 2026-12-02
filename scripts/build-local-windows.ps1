[CmdletBinding()]
param(
    [string]$OutputRoot,
    [switch]$NoOpen
)

Set-StrictMode -Version Latest
$ErrorActionPreference = 'Stop'
$PSNativeCommandUseErrorActionPreference = $false
$utf8 = New-Object System.Text.UTF8Encoding($false)
$OutputEncoding = $utf8
$projectRoot = [IO.Path]::GetFullPath((Join-Path $PSScriptRoot '..'))
$workspaceRoot = Split-Path $projectRoot -Parent
if (!$OutputRoot) { $OutputRoot = Join-Path $workspaceRoot 'packages' }
$OutputRoot = [IO.Path]::GetFullPath($ExecutionContext.SessionState.Path.GetUnresolvedProviderPathFromPSPath($OutputRoot))
$originalLocation = Get-Location
$tempParent = if ($env:TEMP) { [IO.Path]::GetFullPath($env:TEMP) } else { [IO.Path]::GetFullPath([IO.Path]::GetTempPath()) }
$runDirectory = $null
$buildLock = $null
$lockAcquired = $false
$outputDirectory = $null
$outputRootCreated = $false
$stagedDelivery = $null
$stagedInstaller = $null
$destination = $null
$published = $false
$exitCode = 1
$oldEnvironment = [Environment]::GetEnvironmentVariables('Process')
$oldEncoding = [Console]::OutputEncoding
$totalTime = [Diagnostics.Stopwatch]::StartNew()

function Test-InDirectory([string]$Path, [string]$Root) {
    $prefix = $Root.TrimEnd('\') + '\'
    return ($Path.TrimEnd('\') + '\').StartsWith($prefix, [StringComparison]::OrdinalIgnoreCase)
}

function Find-BuildPathRedirect([string]$Path) {
    for ($current = $Path; $current; $current = [IO.Path]::GetDirectoryName($current)) {
        try { $attributes = [IO.File]::GetAttributes($current) }
        catch [IO.FileNotFoundException] { continue }
        catch [IO.DirectoryNotFoundException] { continue }
        if ($attributes -band [IO.FileAttributes]::ReparsePoint) { return $current }
    }
}

function Assert-OrdinaryBuildPath([string]$Path) {
    $redirect = Find-BuildPathRedirect $Path
    if ($redirect) { throw "Build path redirects through $redirect" }
}

function Resolve-BuildCacheSource([string]$Path) {
    $absolute = [IO.Path]::GetFullPath($Path)
    $redirect = Find-BuildPathRedirect $absolute
    if (!$redirect) { return $absolute }
    Assert-OrdinaryBuildPath ([IO.Path]::GetDirectoryName($redirect))
    $entry = Get-Item -LiteralPath $redirect -Force
    $targets = @($entry.Target)
    if ($entry.LinkType -ne 'Junction' -or $targets.Count -ne 1 -or $targets[0] -notmatch '^[A-Za-z]:\\') {
        throw "Unsupported build cache redirect through $redirect"
    }
    $relativePath = $absolute.Substring($redirect.Length).TrimStart('\')
    return [IO.Path]::GetFullPath([IO.Path]::Combine($targets[0], $relativePath))
}

function Clear-ReadOnlyBuildEntries([string]$Directory) {
    foreach ($entry in [IO.DirectoryInfo]::new($Directory).EnumerateFileSystemInfos()) {
        if ($entry.Attributes -band [IO.FileAttributes]::ReparsePoint) { continue }
        if ($entry.Attributes -band [IO.FileAttributes]::ReadOnly) {
            $entry.Attributes = $entry.Attributes -band (-bnot [IO.FileAttributes]::ReadOnly)
        }
        if ($entry -is [IO.DirectoryInfo]) { Clear-ReadOnlyBuildEntries $entry.FullName }
    }
}

function Remove-BuildDirectory([string]$Path) {
    $absolute = [IO.Path]::GetFullPath($Path)
    if ($absolute -ine $runDirectory -or !(Test-InDirectory $absolute $tempParent) -or
        [IO.Path]::GetDirectoryName($absolute).TrimEnd('\') -ine $tempParent.TrimEnd('\') -or
        [IO.Path]::GetFileName($absolute) -cnotmatch '^aicanvas-[a-f0-9]{12}$') {
        throw "Refusing to remove a directory outside this run: $absolute"
    }
    for ($attempt = 1; $attempt -le 5; $attempt++) {
        try {
            Assert-OrdinaryBuildPath $absolute
            if ([IO.Directory]::Exists($absolute)) {
                try { [IO.Directory]::Delete($absolute, $true) }
                catch [UnauthorizedAccessException] {
                    Clear-ReadOnlyBuildEntries $absolute
                    [IO.Directory]::Delete($absolute, $true)
                }
            }
            return
        } catch {
            if ($attempt -eq 5) { throw }
            Start-Sleep -Milliseconds (250 * $attempt)
        }
    }
}

function Copy-BuildFiles([string]$Source, [string]$Destination, [string[]]$Files = @('*'), [switch]$Tree) {
    Assert-OrdinaryBuildPath $Source
    Assert-OrdinaryBuildPath $Destination
    $copyArguments = @($Source, $Destination) + $Files + @('/COPY:DT', '/R:1', '/W:1', '/XJ', '/XJD', '/XJF', '/NFL', '/NDL', '/NJH', '/NJS', '/NP')
    if ($Tree) { $copyArguments += @('/E', '/MT:8') }
    $copyArguments += @('/XD', '.git', '.cargo', 'node_modules', 'target', 'tmp.*',
        '/XF', '.env*', '*.local', '*.key', '*.pem', '*.pfx', '*.p12', '*.tsbuildinfo', '*.log',
        (Join-Path $projectRoot 'src-tauri\resources\ai-canvas-mcp.mjs'),
        (Join-Path $projectRoot 'src-tauri\resources\DirectML.dll'))
    & $robocopy @copyArguments | Out-Host
    if ($LASTEXITCODE -ge 8) { throw "Could not copy $Source (robocopy exit $LASTEXITCODE)." }
}

function Copy-RequiredBuildFile([string]$RelativePath, [string]$DestinationRoot) {
    $source = Join-Path $projectRoot $RelativePath
    $destination = Join-Path $DestinationRoot $RelativePath
    Assert-OrdinaryBuildPath $source
    if (![IO.File]::Exists($source)) { throw "Required build input is missing: $RelativePath" }
    Assert-OrdinaryBuildPath $destination
    [IO.Directory]::CreateDirectory([IO.Path]::GetDirectoryName($destination)) | Out-Null
    [IO.File]::Copy($source, $destination, $false)
}

function Copy-ExistingBuildCache([string]$Source, [string]$Destination, [string[]]$Files = @('*')) {
    if (!(Test-Path -LiteralPath $Source -PathType Container -ErrorAction SilentlyContinue)) { return }
    $workingCopy = [IO.Path]::GetFullPath((Join-Path $runDirectory ('seed-' + [Guid]::NewGuid().ToString('N'))))
    $Destination = [IO.Path]::GetFullPath($Destination)
    if (!(Test-InDirectory $workingCopy $runDirectory) -or !(Test-InDirectory $Destination $runDirectory) -or $Destination -eq $runDirectory) {
        throw 'Invalid build cache staging path.'
    }
    try {
        $readPath = Resolve-BuildCacheSource $Source
        if ((Test-InDirectory $workingCopy $readPath) -or (Test-InDirectory $readPath $runDirectory)) {
            throw 'Build cache source overlaps this run.'
        }
        Copy-BuildFiles $readPath $workingCopy -Files $Files -Tree
        Assert-OrdinaryBuildPath $workingCopy
        Assert-OrdinaryBuildPath $Destination
        [IO.Directory]::CreateDirectory([IO.Path]::GetDirectoryName($Destination)) | Out-Null
        [IO.Directory]::Move($workingCopy, $Destination)
    } catch {
        Write-Warning "Could not reuse cache from ${Source}; continuing with downloads. $($_.Exception.Message)"
    }
}

function Invoke-BuildStep([string]$Label, [string]$Executable, [string[]]$Arguments, [switch]$CompactFrontendOutput) {
    Write-Host "`n=== $Label ==="
    $elapsed = [Diagnostics.Stopwatch]::StartNew()
    $previousPreference = $ErrorActionPreference
    $dynamicImportWarnings = 0
    try {
        $ErrorActionPreference = 'Continue'
        & $Executable @Arguments 2>&1 | ForEach-Object {
            $line = if ($_ -is [System.Management.Automation.ErrorRecord]) { $_.Exception.Message } else { [string]$_ }
            $line = $line -replace '\x1b\[[0-?]*[ -/]*[@-~]', ''
            if ($CompactFrontendOutput -and $line -match '^\[INEFFECTIVE_DYNAMIC_IMPORT\]') {
                $dynamicImportWarnings++
            } elseif (!$CompactFrontendOutput -or $line -notmatch '^dist/.+\s+\d[\d,.]*\s+kB(?:\s|$)') {
                Write-Host $line
            }
        }
        $stepExit = $LASTEXITCODE
    } finally { $ErrorActionPreference = $previousPreference }
    if ($dynamicImportWarnings) {
        Write-Host "$dynamicImportWarnings ineffective dynamic imports reported by Vite."
    }
    if ($stepExit -ne 0) { throw "$Label failed (exit $stepExit). See the console output above." }
    Write-Host ('{0}: {1:N1}s' -f $Label, $elapsed.Elapsed.TotalSeconds)
}

try {
    if ([Environment]::OSVersion.Platform -ne [PlatformID]::Win32NT) { throw 'This script requires Windows x64.' }
    if (![Environment]::Is64BitOperatingSystem) { throw 'Windows x64 is required.' }
    [Console]::OutputEncoding = $utf8
    $sourceDirectories = @('src', 'public', 'scripts', 'sdk', 'src-tauri')
    $reservedLocations = @((Join-Path $workspaceRoot '.build-cache')) +
        @(($sourceDirectories + @('doc', 'dist', 'node_modules', '.git')) | ForEach-Object { Join-Path $projectRoot $_ })
    Assert-OrdinaryBuildPath $OutputRoot
    if ([IO.File]::Exists($OutputRoot)) { throw "The delivery path is a file: $OutputRoot" }
    foreach ($location in $reservedLocations) {
        if (Test-InDirectory $OutputRoot $location) { throw "Choose an output directory outside $location" }
    }
    Assert-OrdinaryBuildPath $tempParent
    if (Test-InDirectory $tempParent $projectRoot) { throw 'TEMP must point outside the source checkout.' }

    $pathHash = [Security.Cryptography.SHA256]::Create()
    try { $lockName = [BitConverter]::ToString($pathHash.ComputeHash($utf8.GetBytes($projectRoot.ToUpperInvariant()))).Replace('-', '') }
    finally { $pathHash.Dispose() }
    $buildLock = [Threading.Mutex]::new($false, "Local\AI-Canvas-Build-$lockName")
    try { $lockAcquired = $buildLock.WaitOne(0) }
    catch [Threading.AbandonedMutexException] { $lockAcquired = $true }
    if (!$lockAcquired) { throw 'Another local build is using this workspace. Wait for it to finish.' }

    $node = (Get-Command node.exe -ErrorAction Stop).Source
    $npm = (Get-Command npm.cmd -ErrorAction Stop).Source
    $robocopy = (Get-Command robocopy.exe -ErrorAction Stop).Source
    $defaultCargoHome = Join-Path ([Environment]::GetFolderPath('UserProfile')) '.cargo'
    $userCargoHome = if ($env:CARGO_HOME) { [IO.Path]::GetFullPath($env:CARGO_HOME) } else { $defaultCargoHome }
    foreach ($cargoHome in @($defaultCargoHome, $userCargoHome) | Select-Object -Unique) {
        $rustBin = Join-Path $cargoHome 'bin'
        if (Test-Path -LiteralPath $rustBin -PathType Container) { $env:Path = $rustBin + ';' + $env:Path }
    }
    foreach ($tool in @('cargo.exe', 'rustc.exe')) { Get-Command $tool -ErrorAction Stop | Out-Null }
    $vswhere = Join-Path ${env:ProgramFiles(x86)} 'Microsoft Visual Studio\Installer\vswhere.exe'
    if (!(Test-Path -LiteralPath $vswhere)) { throw 'Visual Studio C++ Build Tools and the Windows SDK are required.' }
    $vsRoot = & $vswhere -latest -products '*' -requires Microsoft.VisualStudio.Component.VC.Tools.x86.x64 -property installationPath
    if (!$vsRoot) { throw 'The Visual Studio C++ x64 toolchain was not found.' }
    $devShell = Join-Path $vsRoot 'Common7\Tools\Launch-VsDevShell.ps1'
    if (!(Test-Path -LiteralPath $devShell)) { throw 'Visual Studio Developer PowerShell was not found.' }

    $runId = [Guid]::NewGuid().ToString('N').Substring(0, 12)
    $scratchPath = Join-Path $tempParent "aicanvas-$runId"
    Assert-OrdinaryBuildPath $scratchPath
    if ((Test-InDirectory $OutputRoot $scratchPath) -or (Test-Path -LiteralPath $scratchPath)) {
        throw "The temporary build directory is not available: $scratchPath"
    }
    [IO.Directory]::CreateDirectory($scratchPath) | Out-Null
    $runDirectory = $scratchPath
    $stageRoot = Join-Path $runDirectory 'app'
    $env:TEMP = Join-Path $runDirectory 'tmp'
    $env:TMP = $env:TEMP
    $env:TMPDIR = $env:TEMP
    [IO.Directory]::CreateDirectory($env:TEMP) | Out-Null
    & $devShell -SkipAutomaticLocation -Arch amd64 -HostArch amd64 | Out-Host
    $cmakeTools = Join-Path $vsRoot 'Common7\IDE\CommonExtensions\Microsoft\CMake'
    $cmakeBin = Join-Path $cmakeTools 'CMake\bin'
    if (Test-Path -LiteralPath $cmakeBin) { $env:Path = $cmakeBin + ';' + $env:Path }
    foreach ($tool in @('cl.exe', 'cmake.exe')) { Get-Command $tool -ErrorAction Stop | Out-Null }
    $ninjaBin = Join-Path $cmakeTools 'Ninja'
    if (Test-Path -LiteralPath (Join-Path $ninjaBin 'ninja.exe') -PathType Leaf) { $env:Path = $ninjaBin + ';' + $env:Path }
    if (Get-Command ninja.exe -ErrorAction SilentlyContinue) {
        $env:CMAKE_GENERATOR = 'Ninja'
    } else {
        Get-Command nmake.exe -ErrorAction Stop | Out-Null
        $env:CMAKE_GENERATOR = 'NMake Makefiles'
    }
    $env:CMAKE_GENERATOR_x86_64_pc_windows_msvc = $env:CMAKE_GENERATOR
    [Environment]::SetEnvironmentVariable('CMAKE_GENERATOR_x86_64-pc-windows-msvc', $env:CMAKE_GENERATOR, 'Process')

    $localAppData = [Environment]::GetFolderPath('LocalApplicationData')
    $ortSource = Join-Path $localAppData 'ort.pyke.io'
    if ($env:ORT_CACHE_DIR) { $ortSource = [IO.Path]::GetFullPath($env:ORT_CACHE_DIR) }
    $env:CARGO_HOME = Join-Path $runDirectory 'cargo'
    $env:CARGO_TARGET_DIR = Join-Path $runDirectory 'target'
    $env:CARGO_BUILD_BUILD_DIR = $env:CARGO_TARGET_DIR
    $env:ORT_CACHE_DIR = Join-Path $runDirectory 'ort'
    $env:npm_config_cache = Join-Path $runDirectory 'npm'
    $env:npm_config_logs_dir = Join-Path $env:npm_config_cache '_logs'
    $env:npm_config_update_notifier = 'false'
    $env:NODE_DISABLE_COMPILE_CACHE = '1'
    $env:RUSTUP_AUTO_INSTALL = '0'
    $env:CARGO_TERM_COLOR = 'never'
    $env:NO_COLOR = '1'
    foreach ($name in @('TAURI_APP_PATH', 'TAURI_FRONTEND_PATH', 'TAURI_SIGNING_PRIVATE_KEY', 'TAURI_SIGNING_PRIVATE_KEY_PASSWORD',
        'RUSTC_WRAPPER', 'RUSTC_WORKSPACE_WRAPPER', 'CARGO_BUILD_RUSTC_WRAPPER', 'CARGO_BUILD_RUSTC_WORKSPACE_WRAPPER')) {
        [Environment]::SetEnvironmentVariable($name, $null, 'Process')
    }

    Write-Host "Temporary packaging workspace: $runDirectory"
    Write-Host 'Copying current build inputs, including saved uncommitted edits.'
    Copy-RequiredBuildFile 'doc\插件开发规范.md' $stageRoot
    Copy-BuildFiles $projectRoot $stageRoot -Files @('package.json', 'package-lock.json', 'tsconfig*.json',
        '*.html', 'plugin-host.json', 'vite.config.*', 'tailwind.config.*', 'postcss.config.*', 'rust-toolchain*', 'LICENSE')
    foreach ($directory in $sourceDirectories) {
        Copy-BuildFiles (Join-Path $projectRoot $directory) (Join-Path $stageRoot $directory) -Tree
    }
    Set-Location -LiteralPath $stageRoot
    $packagePath = Join-Path $stageRoot 'package.json'
    $package = [IO.File]::ReadAllText($packagePath, $utf8) | ConvertFrom-Json
    $tauri = [IO.File]::ReadAllText((Join-Path $stageRoot 'src-tauri\tauri.conf.json'), $utf8) | ConvertFrom-Json
    $cargoToml = [IO.File]::ReadAllText((Join-Path $stageRoot 'src-tauri\Cargo.toml'), $utf8)
    $cargoVersion = [regex]::Match($cargoToml, '(?ms)^\[package\]\s*.*?^version\s*=\s*"([^"]+)"').Groups[1].Value
    if ($package.version -ne $tauri.version -or $package.version -ne $cargoVersion) { throw 'package.json, tauri.conf.json and Cargo.toml versions must match.' }
    if ($package.version -notmatch '^\d+\.\d+\.\d+(?:-[A-Za-z0-9.-]+)?$') { throw 'Invalid application version.' }
    $postinstall = $package.scripts.PSObject.Properties['postinstall']
    if ($postinstall -and $postinstall.Value -eq 'node scripts/setup-hooks.js') {
        $package.scripts.PSObject.Properties.Remove('postinstall')
        [IO.File]::WriteAllText($packagePath, ($package | ConvertTo-Json -Depth 20), $utf8)
    }

    $target = 'x86_64-pc-windows-msvc'
    Write-Host 'Copying available dependency downloads and NSIS tools without modifying their original caches.'
    $cargoRegistry = Join-Path $userCargoHome 'registry'
    $stageRegistry = Join-Path $env:CARGO_HOME 'registry'
    $cachedCrates = Join-Path $cargoRegistry 'cache'
    if (Test-Path -LiteralPath $cachedCrates -PathType Container) {
        foreach ($registry in Get-ChildItem -LiteralPath $cachedCrates -Directory -Filter 'index.crates.io-*' -ErrorAction SilentlyContinue) {
            Copy-ExistingBuildCache $registry.FullName (Join-Path $stageRegistry "cache\$($registry.Name)") -Files @('*.crate')
            Copy-ExistingBuildCache (Join-Path $cargoRegistry "index\$($registry.Name)") (Join-Path $stageRegistry "index\$($registry.Name)")
        }
    }
    Copy-ExistingBuildCache (Join-Path $ortSource "dfbin\$target") (Join-Path $env:ORT_CACHE_DIR "dfbin\$target")
    Copy-ExistingBuildCache (Join-Path $localAppData 'tauri\NSIS') (Join-Path $env:CARGO_TARGET_DIR '.tauri\NSIS')

    Invoke-BuildStep 'Install locked npm dependencies' $npm @('ci', '--include=dev', '--global=false', '--no-audit', '--no-fund')
    $cli = Join-Path $stageRoot 'node_modules\@tauri-apps\cli\tauri.js'
    $localConfig = Join-Path $runDirectory 'tauri-local.config.json'
    $bundle = @{ createUpdaterArtifacts = $false; useLocalToolsDir = $true; windows = @{ nsis = @{ compression = 'zlib' } } }
    $localOverrides = @{ bundle = $bundle }
    [IO.File]::WriteAllText($localConfig, ($localOverrides | ConvertTo-Json -Depth 5), $utf8)
    $releaseRoot = Join-Path $env:CARGO_TARGET_DIR "$target\release"
    foreach ($directory in @($releaseRoot, (Join-Path $releaseRoot 'build'))) {
        foreach ($child in @('examples', 'deps')) { [IO.Directory]::CreateDirectory((Join-Path $directory $child)) | Out-Null }
    }
    Invoke-BuildStep 'Build frontend, MCP adapter and Rust application' $node @(
        $cli, 'build', '--target', $target, '--no-bundle', '--ci', '--no-sign', '--config', $localConfig, '--', '--locked'
    ) -CompactFrontendOutput

    $directML = $null
    foreach ($candidate in @((Join-Path $releaseRoot 'build\DirectML.dll'), (Join-Path $releaseRoot 'DirectML.dll'))) {
        if (Test-Path -LiteralPath $candidate -PathType Leaf) { $directML = $candidate; break }
    }
    if (!$directML) { throw 'The default ONNX build did not produce DirectML.dll. Refusing to create an incomplete installer.' }
    $stagedRuntime = Join-Path $stageRoot 'src-tauri\resources\DirectML.dll'
    [IO.File]::Copy($directML, $stagedRuntime, $false)
    if ([IO.FileInfo]::new($stagedRuntime).Length -eq 0) { throw 'DirectML.dll is empty. Refusing to create an incomplete installer.' }
    $bundle['resources'] = @{ 'resources/DirectML.dll' = 'DirectML.dll' }
    [IO.File]::WriteAllText($localConfig, ($localOverrides | ConvertTo-Json -Depth 5), $utf8)
    Write-Host ('DirectML runtime SHA-256: ' + (Get-FileHash -LiteralPath $stagedRuntime -Algorithm SHA256).Hash)
    Invoke-BuildStep 'Bundle the Windows NSIS installer with its runtime DLL' $node @(
        $cli, 'bundle', '--target', $target, '--bundles', 'nsis', '--ci', '--no-sign', '--config', $localConfig
    )

    $installers = @(Get-ChildItem -LiteralPath (Join-Path $releaseRoot 'bundle\nsis') -Filter '*-setup.exe' -File)
    if ($installers.Count -ne 1 -or $installers[0].Length -eq 0) { throw 'Expected exactly one non-empty NSIS installer from this run.' }
    $installer = $installers[0]
    Assert-OrdinaryBuildPath $installer.FullName
    $installerHash = (Get-FileHash -LiteralPath $installer.FullName -Algorithm SHA256).Hash
    $buildName = 'AI-Canvas-{0}-local-{1}-{2}' -f $package.version, (Get-Date -Format 'yyyyMMdd-HHmmss'), $runId
    $outputDirectory = Join-Path $OutputRoot $buildName
    $destination = Join-Path $outputDirectory $installer.Name
    Assert-OrdinaryBuildPath $destination
    if (Test-Path -LiteralPath $outputDirectory) { throw "The delivery directory already exists: $outputDirectory" }
    if (![IO.Directory]::Exists($OutputRoot)) {
        [IO.Directory]::CreateDirectory($OutputRoot) | Out-Null
        $outputRootCreated = $true
    }
    $sameVolume = [IO.Path]::GetPathRoot($installer.FullName) -ieq [IO.Path]::GetPathRoot($outputDirectory)
    $deliveryParent = if ($sameVolume) { $runDirectory } else { $OutputRoot }
    $deliveryStage = Join-Path $deliveryParent ".aicanvas-delivery-$runId"
    Assert-OrdinaryBuildPath $deliveryStage
    if (Test-Path -LiteralPath $deliveryStage) { throw "The delivery staging directory already exists: $deliveryStage" }
    [IO.Directory]::CreateDirectory($deliveryStage) | Out-Null
    $stagedDelivery = $deliveryStage
    $stagedInstaller = Join-Path $stagedDelivery $installer.Name
    if ($sameVolume) {
        [IO.File]::Move($installer.FullName, $stagedInstaller)
    } else {
        [IO.File]::Copy($installer.FullName, $stagedInstaller, $false)
        if ((Get-FileHash -LiteralPath $stagedInstaller -Algorithm SHA256).Hash -ne $installerHash) {
            throw 'The copied installer failed SHA-256 verification.'
        }
    }
    Assert-OrdinaryBuildPath $stagedInstaller
    Assert-OrdinaryBuildPath $outputDirectory
    [IO.Directory]::Move($stagedDelivery, $outputDirectory)
    $published = $true
    $exitCode = 0
    Write-Host "Installer SHA-256: $installerHash"
} catch {
    Write-Host ('BUILD FAILED: ' + $_.Exception.Message)
} finally {
    try {
        if ($runDirectory) { Set-Location -LiteralPath $tempParent -ErrorAction SilentlyContinue }
        if (!$published -and ($stagedDelivery -or $outputRootCreated)) {
            try {
                if ($stagedDelivery -and !(Test-InDirectory $stagedDelivery $runDirectory)) {
                    Assert-OrdinaryBuildPath $stagedInstaller
                    [IO.File]::Delete($stagedInstaller)
                    [IO.Directory]::Delete($stagedDelivery)
                }
                if ($outputRootCreated) {
                    Assert-OrdinaryBuildPath $OutputRoot
                    if (!([IO.Directory]::EnumerateFileSystemEntries($OutputRoot) | Select-Object -First 1)) {
                        [IO.Directory]::Delete($OutputRoot)
                    }
                }
            } catch {
                $cleanupLocation = if ($stagedDelivery -and !(Test-InDirectory $stagedDelivery $runDirectory)) { $stagedDelivery } else { $OutputRoot }
                Write-Host "Delivery cleanup failed for ${cleanupLocation}: $($_.Exception.Message)"
                $exitCode = 2
            }
        }
        if ($runDirectory) {
            try { Remove-BuildDirectory $runDirectory }
            catch {
                Write-Host "Temporary workspace cleanup failed for ${runDirectory}: $($_.Exception.Message)"
                $exitCode = 2
            }
        }
    } finally {
        if ($lockAcquired) { $buildLock.ReleaseMutex() }
        if ($buildLock) { $buildLock.Dispose() }
        foreach ($name in [Environment]::GetEnvironmentVariables('Process').Keys) {
            if (!$oldEnvironment.ContainsKey($name)) { [Environment]::SetEnvironmentVariable($name, $null, 'Process') }
        }
        foreach ($name in $oldEnvironment.Keys) {
            if ([Environment]::GetEnvironmentVariable($name, 'Process') -cne $oldEnvironment[$name]) {
                [Environment]::SetEnvironmentVariable($name, $oldEnvironment[$name], 'Process')
            }
        }
        [Console]::OutputEncoding = $oldEncoding
        Set-Location -LiteralPath $originalLocation.Path -ErrorAction SilentlyContinue
    }
}
if ($exitCode -eq 0) { Write-Host "BUILD SUCCEEDED. Installer: $destination" }
elseif ($published) { Write-Host "Installer created at $destination, but cleanup is incomplete." }
Write-Host ('Total elapsed: {0:N1}s' -f $totalTime.Elapsed.TotalSeconds)
if ($exitCode -eq 0 -and !$NoOpen) {
    try { Start-Process explorer.exe -ArgumentList @('"' + $outputDirectory + '"') | Out-Null }
    catch { Write-Warning ('Could not open installer folder: ' + $_.Exception.Message) }
}
exit $exitCode
