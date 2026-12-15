BeforeAll {
    . "$PSScriptRoot/../install.ps1"
}
Describe 'Nova Cast Windows installer' {
    BeforeEach {
        $script:userPath = 'C:\Existing'
        $script:userPathKind = [Microsoft.Win32.RegistryValueKind]::ExpandString
        $script:sessionPath = $env:Path
        $script:originalUserProfile = $env:USERPROFILE
        Mock Get-NovaUserPath { $script:userPath }
        Mock Get-NovaUserPathKind { $script:userPathKind }
        Mock Send-NovaEnvironmentChange { }
        Mock Set-NovaUserPath { param($Value, $Kind) $script:userPath = $Value; $script:userPathKind = $Kind }
    }
    AfterEach {
        $env:Path = $script:sessionPath
        $env:USERPROFILE = $script:originalUserProfile
    }
    It 'preserves unexpanded user entries and ExpandString on install and uninstall' {
        $env:USERPROFILE = 'C:\Users\Fixture'
        $script:userPath = '%USERPROFILE%\bin;C:\Existing'
        Update-NovaUserPath 'C:\NovaCast\bin' | Should -BeTrue
        $script:userPath | Should -Be '%USERPROFILE%\bin;C:\Existing;C:\NovaCast\bin'
        $script:userPathKind | Should -Be ([Microsoft.Win32.RegistryValueKind]::ExpandString)
        Update-NovaUserPath 'C:\NovaCast\bin' -Remove | Should -BeFalse
        $script:userPath | Should -Be '%USERPROFILE%\bin;C:\Existing'
        $script:userPathKind | Should -Be ([Microsoft.Win32.RegistryValueKind]::ExpandString)
        Should -Invoke Send-NovaEnvironmentChange -Times 2 -Exactly
    }
    It 'matches raw and expanded install entries and updates the current session' {
        $env:USERPROFILE = 'C:\Users\Fixture'
        $script:userPath = '%USERPROFILE%\bin;C:\Existing'
        $env:Path = 'C:\Session'
        Update-NovaUserPath 'C:\Users\Fixture\bin' | Should -BeFalse
        $env:Path | Should -Be 'C:\Session;C:\Users\Fixture\bin'
        Update-NovaUserPath '%USERPROFILE%\bin' -Remove | Should -BeFalse
        $script:userPath | Should -Be 'C:\Existing'
        $env:Path | Should -Be 'C:\Session'
        $script:userPath = 'C:\Users\Fixture\bin'
        Update-NovaUserPath '%USERPROFILE%\bin' | Should -BeFalse
        Update-NovaUserPath '%USERPROFILE%\bin' -Remove | Should -BeFalse
        $script:userPath | Should -Be ''
    }
    It 'handles missing PATH and preserves plain String values without variables' {
        $script:userPath = $null
        Update-NovaUserPath 'C:\NovaCast\bin' | Should -BeTrue
        $script:userPath | Should -Be 'C:\NovaCast\bin'
        $script:userPathKind | Should -Be ([Microsoft.Win32.RegistryValueKind]::ExpandString)
        $script:userPathKind = [Microsoft.Win32.RegistryValueKind]::String
        Update-NovaUserPath 'C:\Other' | Should -BeTrue
        $script:userPathKind | Should -Be ([Microsoft.Win32.RegistryValueKind]::String)
        Update-NovaUserPath 'C:\Other' -Remove | Should -BeFalse
        $script:userPathKind | Should -Be ([Microsoft.Win32.RegistryValueKind]::String)
    }
    It 'detects AMD64 and x86_64, rejecting other architectures' {
        Get-NovaTarget 'AMD64' | Should -Be 'x86_64-pc-windows-msvc'
        Get-NovaTarget 'x86_64' | Should -Be 'x86_64-pc-windows-msvc'
        { Get-NovaTarget 'ARM64' } | Should -Throw 'Unsupported platform: Windows/ARM64.'
        { Get-NovaTarget 'x86' } | Should -Throw 'Unsupported platform: Windows/x86.'
    }
    It 'updates user PATH idempotently and removes only the install entry' {
        Update-NovaUserPath 'C:\NovaCast\bin' | Should -BeTrue
        Update-NovaUserPath 'c:\novacast\bin\' | Should -BeFalse
        $script:userPath | Should -Be 'C:\Existing;C:\NovaCast\bin'
        Update-NovaUserPath 'C:\NovaCast\bin' -Remove | Should -BeFalse
        $script:userPath | Should -Be 'C:\Existing'
        Should -Invoke Set-NovaUserPath -Times 2 -Exactly
    }
    Context 'fixture archive' {
        BeforeEach {
            $script:fixture = Join-Path $TestDrive ([guid]::NewGuid().ToString('N'))
            $null = New-Item -ItemType Directory -Path $script:fixture
            $script:directory = Join-Path $script:fixture 'installed'
            $script:archiveName = 'nova-cast-0.4.0-x86_64-pc-windows-msvc.tar.gz'
            $script:archivePath = Join-Path $script:fixture $script:archiveName
            [IO.File]::WriteAllBytes((Join-Path $script:fixture 'nova-cast.exe'), [byte[]](1,2,3))
            & tar.exe -czf $script:archivePath -C $script:fixture nova-cast.exe
            if ($LASTEXITCODE -ne 0) { throw 'Fixture tar failed' }
            $script:digest = (Get-FileHash $script:archivePath -Algorithm SHA256).Hash
            $script:jsonHash = $script:digest
            $script:sumsHash = $script:digest
            Mock Get-NovaTarget { 'x86_64-pc-windows-msvc' }
            Mock Invoke-NovaVersion { 'nova-cast 0.4.0' }
            Mock Get-NovaFile {
                param($Url, $Destination, $Name)
                if ($Name -eq 'latest.json') {
                    @{ native = @{ version = '0.4.0'; binaries = @{ 'x86_64-pc-windows-msvc' = @{ archive = $script:archiveName; sha256 = $script:jsonHash } } } } | ConvertTo-Json -Depth 6 | Set-Content $Destination
                } elseif ($Name -eq 'SHA256SUMS') {
                    "$script:sumsHash  $script:archiveName" | Set-Content $Destination
                } else { Copy-Item $script:archivePath $Destination }
            }
        }
        It 'aborts checksum mismatch without installing a binary or changing PATH' {
            $script:sumsHash = '0' * 64
            { Invoke-NovaInstall 'latest' $script:directory 'https://fixture.invalid' } | Should -Throw 'Archive checksum does not match SHA256SUMS.'
            Test-Path (Join-Path $script:directory 'nova-cast.exe') | Should -BeFalse
            Should -Invoke Set-NovaUserPath -Times 0 -Exactly
            Should -Invoke Invoke-NovaVersion -Times 0 -Exactly
        }
        It 'also checks the JSON hash' {
            $script:jsonHash = '0' * 64
            { Invoke-NovaInstall 'latest' $script:directory 'https://fixture.invalid' } | Should -Throw 'Archive checksum does not match latest.json.'
            Test-Path (Join-Path $script:directory 'nova-cast.exe') | Should -BeFalse
        }
        It 'installs twice with one user PATH entry, then uninstalls' {
            Invoke-NovaInstall 'latest' $script:directory 'https://fixture.invalid' | Should -Contain 'nova-cast install: nova-cast 0.4.0'
            Invoke-NovaInstall '0.4.0' $script:directory 'https://fixture.invalid' | Should -Contain 'nova-cast install: nova-cast 0.4.0'
            Test-Path (Join-Path $script:directory 'nova-cast.exe') | Should -BeTrue
            Should -Invoke Set-NovaUserPath -Times 1 -Exactly
            Invoke-NovaInstall 'latest' $script:directory 'https://fixture.invalid' -Remove | Should -Contain 'nova-cast install: Uninstalled nova-cast.'
            Test-Path (Join-Path $script:directory 'nova-cast.exe') | Should -BeFalse
            $script:userPath | Should -Be 'C:\Existing'
        }
        It 'preserves a working installation if the candidate cannot execute' {
            Invoke-NovaInstall 'latest' $script:directory 'https://fixture.invalid'
            Mock Invoke-NovaVersion { throw 'Downloaded binary could not run --version.' }
            { Invoke-NovaInstall 'latest' $script:directory 'https://fixture.invalid' } | Should -Throw 'Downloaded binary could not run --version.'
            [Convert]::ToBase64String([IO.File]::ReadAllBytes((Join-Path $script:directory 'nova-cast.exe'))) | Should -Be 'AQID'
        }
    }
}
