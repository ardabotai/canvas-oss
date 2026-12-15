# Compatible with Windows PowerShell 5.1 and irm ... | iex.
[CmdletBinding()]
param(
    [string]$Version = $env:NOVA_CAST_VERSION,
    [string]$InstallDir = $env:NOVA_CAST_INSTALL_DIR,
    [switch]$Uninstall,
    [string]$BaseUrl = $env:NOVA_CAST_BASE_URL
)

function Write-NovaProgress {
    param([string]$Message)
    Write-Output "nova-cast install: $Message"
}
function Get-NovaTarget {
    param([string]$Architecture = $(if ($env:PROCESSOR_ARCHITEW6432) { $env:PROCESSOR_ARCHITEW6432 } else { $env:PROCESSOR_ARCHITECTURE }))
    if ($Architecture -notin @('AMD64', 'x86_64')) { throw "Unsupported platform: Windows/$Architecture." }
    return 'x86_64-pc-windows-msvc'
}
# Registry and notification wrappers are mocked by Pester; tests never change user PATH.
function Get-NovaUserPath {
    $key = [Microsoft.Win32.Registry]::CurrentUser.OpenSubKey('Environment', $true)
    if ($null -eq $key) { return '' }
    try { return $key.GetValue('Path', '', [Microsoft.Win32.RegistryValueOptions]::DoNotExpandEnvironmentNames) }
    finally { $key.Dispose() }
}
function Get-NovaUserPathKind {
    $key = [Microsoft.Win32.Registry]::CurrentUser.OpenSubKey('Environment', $true)
    if ($null -eq $key) { return [Microsoft.Win32.RegistryValueKind]::ExpandString }
    try {
        if ($key.GetValueNames() -notcontains 'Path') { return [Microsoft.Win32.RegistryValueKind]::ExpandString }
        return $key.GetValueKind('Path')
    } finally { $key.Dispose() }
}
function Set-NovaUserPath {
    param([string]$Value, [Microsoft.Win32.RegistryValueKind]$Kind)
    $key = [Microsoft.Win32.Registry]::CurrentUser.CreateSubKey('Environment')
    try { $key.SetValue('Path', $Value, $Kind) }
    finally { $key.Dispose() }
}
function Send-NovaEnvironmentChange {
    # Notification is best-effort: a hung window or unavailable user32 must not fail installation.
    try {
        if (-not ('NovaCast.EnvironmentNotification' -as [type])) {
            Add-Type -TypeDefinition @'
using System;
using System.Runtime.InteropServices;
namespace NovaCast {
    public static class EnvironmentNotification {
        [DllImport("user32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
        public static extern IntPtr SendMessageTimeout(IntPtr window, uint message,
            UIntPtr wParam, string lParam, uint flags, uint timeout, out UIntPtr result);
    }
}
'@ -ErrorAction Stop
        }
        $result = [UIntPtr]::Zero
        $null = [NovaCast.EnvironmentNotification]::SendMessageTimeout(
            [IntPtr]0xffff, 0x001a, [UIntPtr]::Zero, 'Environment', 2, 1000, [ref]$result)
    } catch { }
}
function Test-NovaPathEntry {
    param([string]$Entry, [string]$Directory)
    $raw = $Directory.TrimEnd('\')
    $expanded = [Environment]::ExpandEnvironmentVariables($Directory).TrimEnd('\')
    return ($Entry.TrimEnd('\') -ieq $raw -or
        [Environment]::ExpandEnvironmentVariables($Entry).TrimEnd('\') -ieq $expanded)
}
function Update-NovaUserPath {
    param([string]$Directory, [switch]$Remove)
    $old = Get-NovaUserPath
    $entries = @($old -split ';' | Where-Object { $_ -ne '' })
    $present = @($entries | Where-Object { Test-NovaPathEntry $_ $Directory }).Count -gt 0
    $changed = $false
    if ($Remove) {
        if ($present) {
            $entries = @($entries | Where-Object { -not (Test-NovaPathEntry $_ $Directory) })
            $changed = $true
        }
    } elseif (-not $present) {
        $entries = @($entries) + $Directory
        $changed = $true
    }
    if ($changed) {
        $new = $entries -join ';'
        $kind = Get-NovaUserPathKind
        if ($kind -ne [Microsoft.Win32.RegistryValueKind]::String -or $old -match '%' -or $new -match '%') {
            $kind = [Microsoft.Win32.RegistryValueKind]::ExpandString
        }
        Set-NovaUserPath -Value $new -Kind $kind
        Send-NovaEnvironmentChange
    }
    # Update this process independently, including when user PATH already contains the entry.
    $sessionEntries = @($env:Path -split ';' | Where-Object { $_ -ne '' })
    if ($Remove) {
        $env:Path = (@($sessionEntries | Where-Object { -not (Test-NovaPathEntry $_ $Directory) }) -join ';')
    } elseif (@($sessionEntries | Where-Object { Test-NovaPathEntry $_ $Directory }).Count -eq 0) {
        $env:Path = ((@($sessionEntries) + [Environment]::ExpandEnvironmentVariables($Directory)) -join ';')
    }
    return ($changed -and -not $Remove)
}
function Get-NovaFile {
    param([string]$Url, [string]$Destination, [string]$Name)
    try { Invoke-WebRequest -UseBasicParsing -Uri $Url -OutFile $Destination -ErrorAction Stop }
    catch { throw "Could not download $Name." }
}
function Test-NovaChecksum {
    param([string]$ArchivePath, [string]$ArchiveName, [string]$Expected, [string]$SumsPath)
    $lines = @(Get-Content -LiteralPath $SumsPath | Where-Object { $_ -match ('^\S+  ' + [regex]::Escape($ArchiveName) + '$') })
    if ($lines.Count -ne 1) { throw 'SHA256SUMS must contain exactly one matching archive line.' }
    $sum = ($lines[0] -split '  ', 2)[0]
    if ($sum -notmatch '^[0-9a-fA-F]{64}$') { throw 'Invalid SHA256SUMS hash.' }
    try { $actual = (Get-FileHash -LiteralPath $ArchivePath -Algorithm SHA256 -ErrorAction Stop).Hash }
    catch { throw 'Could not hash archive.' }
    if ($actual -ine $sum) { throw 'Archive checksum does not match SHA256SUMS.' }
    if ($actual -ine $Expected) { throw 'Archive checksum does not match latest.json.' }
}
function Invoke-NovaVersion {
    param([string]$Binary, [switch]$Installed)
    $message = 'Downloaded binary could not run --version.'
    if ($Installed) { $message = 'Installed binary could not run --version.' }
    try {
        $text = & $Binary --version 2>$null
        if ($LASTEXITCODE -ne 0) { throw $message }
        return ($text -join "`n")
    } catch { throw $message }
}
function Invoke-NovaInstall {
    param([string]$RequestedVersion, [string]$Directory, [string]$Base, [switch]$Remove)
    $ErrorActionPreference = 'Stop'
    $work = $null
    $staged = $null
    try {
        if (-not [IO.Path]::IsPathRooted($Directory)) { throw 'InstallDir must be an absolute path.' }
        if ($Directory -match '[\r\n]') { throw 'InstallDir must not contain line breaks.' }
        $binary = Join-Path $Directory 'nova-cast.exe'
        if ($Remove) {
            try { if (Test-Path -LiteralPath $binary) { Remove-Item -LiteralPath $binary -Force } }
            catch { throw 'Could not remove installed binary.' }
            try { $null = Update-NovaUserPath -Directory $Directory -Remove }
            catch { throw 'Could not update user PATH.' }
            Write-NovaProgress 'Uninstalled nova-cast.'
            return
        }
        $target = Get-NovaTarget
        if (-not (Get-Command tar.exe -ErrorAction SilentlyContinue)) { throw 'Required command not found: tar.exe.' }
        try {
            $work = Join-Path ([IO.Path]::GetTempPath()) ('nova-cast-' + [guid]::NewGuid().ToString('N'))
            $null = New-Item -ItemType Directory -Path $work
        } catch { throw 'Could not create temporary directory.' }
        Write-NovaProgress "Resolving release for $target."
        $metadata = Join-Path $work 'latest.json'
        Get-NovaFile "$Base/latest.json" $metadata 'latest.json'
        try {
            $latest = Get-Content -LiteralPath $metadata -Raw | ConvertFrom-Json
            $native = $latest.native
            if ($null -eq $native -or $null -eq $native.binaries) { throw 'invalid' }
            $spec = $native.binaries.PSObject.Properties[$target]
            if ($null -ne $spec) { $spec = $spec.Value }
        } catch { throw 'Invalid latest.json metadata.' }
        if ($null -eq $spec) { throw "Target not published in latest.json: $target." }
        $release = $native.version
        $archive = $spec.archive
        $expected = $spec.sha256
        if ($release -isnot [string] -or $release -notmatch '^[A-Za-z0-9._-]+$' -or
            $archive -isnot [string] -or $archive -cne "nova-cast-$release-$target.tar.gz" -or
            $expected -isnot [string] -or $expected -notmatch '^[0-9a-fA-F]{64}$') { throw 'Invalid latest.json metadata.' }
        if ($RequestedVersion -ne 'latest' -and $RequestedVersion -ne $release) { throw "Requested version not published in latest.json: $RequestedVersion." }
        Write-NovaProgress "Downloading $archive."
        $archivePath = Join-Path $work $archive
        $sumsPath = Join-Path $work 'SHA256SUMS'
        Get-NovaFile "$Base/$archive" $archivePath $archive
        Get-NovaFile "$Base/SHA256SUMS" $sumsPath 'SHA256SUMS'
        Test-NovaChecksum $archivePath $archive $expected $sumsPath
        Write-NovaProgress 'Verified archive against latest.json and SHA256SUMS.'
        $entries = @(& tar.exe -tzf $archivePath 2>$null)
        if ($LASTEXITCODE -ne 0) { throw 'Could not extract archive.' }
        if ($entries.Count -ne 1 -or $entries[0] -cne 'nova-cast.exe') { throw 'Archive must contain only the nova-cast.exe binary.' }
        $details = @(& tar.exe -tvzf $archivePath 2>$null)
        if ($LASTEXITCODE -ne 0) { throw 'Could not extract archive.' }
        if ($details.Count -ne 1 -or -not $details[0].StartsWith('-')) { throw 'Archive must contain only the nova-cast.exe binary.' }
        & tar.exe -xzf $archivePath -C $work 2>$null
        if ($LASTEXITCODE -ne 0) { throw 'Could not extract archive.' }
        $candidate = Join-Path $work 'nova-cast.exe'
        $null = Invoke-NovaVersion $candidate
        try {
            $null = New-Item -ItemType Directory -Path $Directory -Force
            $staged = Join-Path $Directory ('.nova-cast.tmp.' + [guid]::NewGuid().ToString('N'))
            Copy-Item -LiteralPath $candidate -Destination $staged
        } catch { throw 'InstallDir is not writable.' }
        try {
            # Same-volume atomic replacement; Move-Item -Force is not atomic on Windows.
            # NullString passes a real null backup path in both Windows PowerShell and pwsh.
            if (Test-Path -LiteralPath $binary) { [IO.File]::Replace($staged, $binary, [NullString]::Value) }
            else { [IO.File]::Move($staged, $binary) }
            $staged = $null
        } catch { throw 'Could not install binary.' }
        Write-NovaProgress "Installed $binary."
        try { $changed = Update-NovaUserPath -Directory $Directory }
        catch { throw 'Could not update user PATH.' }
        if ($changed) { Write-NovaProgress 'PATH updated; restart shell.' }
        $chrome = $false
        if ($env:NOVA_HOST_CHROME -and (Test-Path -LiteralPath $env:NOVA_HOST_CHROME -PathType Leaf)) { $chrome = $true }
        foreach ($root in @($env:ProgramFiles, ${env:ProgramFiles(x86)}, $env:LOCALAPPDATA)) {
            if ($root -and (Test-Path -LiteralPath (Join-Path $root 'Google\Chrome\Application\chrome.exe') -PathType Leaf)) { $chrome = $true }
        }
        if (-not $chrome) { Write-NovaProgress 'Chrome not found; install Chrome/Chromium or set NOVA_HOST_CHROME to its executable.' }
        Write-NovaProgress (Invoke-NovaVersion $binary -Installed)
    } finally {
        if ($staged -and (Test-Path -LiteralPath $staged)) { Remove-Item -LiteralPath $staged -Force -ErrorAction SilentlyContinue }
        if ($work -and (Test-Path -LiteralPath $work)) { Remove-Item -LiteralPath $work -Recurse -Force -ErrorAction SilentlyContinue }
    }
}
# Dot-sourcing exposes helpers to the test harness without executing installation.
if ($MyInvocation.InvocationName -ne '.') {
    try {
        if (-not $Version) { $Version = 'latest' }
        if (-not $InstallDir) { $InstallDir = Join-Path $env:LOCALAPPDATA 'NovaCast\bin' }
        if (-not $BaseUrl) { $BaseUrl = 'https://downloads.ardabot.ai' }
        # TLS 1.2 is needed on stock Windows PowerShell 5.1.
        [Net.ServicePointManager]::SecurityProtocol = [Net.ServicePointManager]::SecurityProtocol -bor [Net.SecurityProtocolType]::Tls12
        Invoke-NovaInstall -RequestedVersion $Version -Directory $InstallDir -Base $BaseUrl.TrimEnd('/') -Remove:($Uninstall -or $env:NOVA_CAST_UNINSTALL -eq '1')
    } catch {
        $message = $_.Exception.Message
        # Unexpected platform/IO exceptions must not emit stack traces or raw response data.
        if ($message -notmatch '^(Unsupported platform: |InstallDir |Could not |Required command not found: |Invalid latest.json metadata\.|Target not published in latest.json: |Requested version not published in latest.json: |SHA256SUMS must contain exactly one matching archive line\.|Invalid SHA256SUMS hash\.|Archive checksum does not match |Archive must contain only the nova-cast.exe binary\.|Downloaded binary could not run --version\.|Installed binary could not run --version\.)') {
            $message = 'Installation failed.'
        }
        [Console]::Error.WriteLine('nova-cast install: error: ' + $message)
        exit 1
    }
}
