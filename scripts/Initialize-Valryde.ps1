<#
.SYNOPSIS
Initializes explicitly selected VALRYDE database tasks.
.DESCRIPTION
BootstrapAdmin invokes the existing audited, transactional first-admin CLI.
An existing active verified Admin with the same email has its password updated
when the supplied password differs. The same password is a no-op. Existing
sessions are revoked when a password changes; different accounts are rejected.
The database connection is prompted securely. Admin seed values come from
ADMIN_BOOTSTRAP_EMAIL, ADMIN_BOOTSTRAP_DISPLAY_NAME and ADMIN_BOOTSTRAP_PASSWORD
in the ignored local .env (or explicit parameters). They are never committed
or echoed. The script does not modify .env.
Run npm ci and database migrations against the intended database beforehand.
.EXAMPLE
.\scripts\Initialize-Valryde.ps1 -Target Local -Step BootstrapAdmin
.EXAMPLE
.\scripts\Initialize-Valryde.ps1 -Target Neon -Step BootstrapAdmin
.EXAMPLE
$connection = Read-Host 'PostgreSQL URL' -AsSecureString
$password = Read-Host 'Admin password' -AsSecureString
.\scripts\Initialize-Valryde.ps1 -Target Local -Step BootstrapAdmin -DatabaseUrl $connection -AdminPassword $password -AdminEmail 'admin@example.test' -AdminDisplayName 'Administrator'
#>
[CmdletBinding()]
param(
    [Parameter(Mandatory)]
    [ValidateSet('Local', 'Neon')]
    [string] $Target,

    [ValidateSet('BootstrapAdmin')]
    [string] $Step = 'BootstrapAdmin',

    [Security.SecureString] $DatabaseUrl,
    [string] $AdminEmail,
    [string] $AdminDisplayName,
    [Security.SecureString] $AdminPassword,

    [ValidateSet('CREATE_FIRST_ADMIN')]
    [string] $Confirmation = 'CREATE_FIRST_ADMIN'
)

Set-StrictMode -Version Latest
$ErrorActionPreference = 'Stop'

function ConvertFrom-ProtectedValue {
    param([Parameter(Mandatory)][Security.SecureString] $Value)
    $pointer = [Runtime.InteropServices.Marshal]::SecureStringToBSTR($Value)
    try {
        return [Runtime.InteropServices.Marshal]::PtrToStringBSTR($pointer)
    }
    finally {
        [Runtime.InteropServices.Marshal]::ZeroFreeBSTR($pointer)
    }
}

function Assert-DatabaseTarget {
    param([Parameter(Mandatory)][string] $Connection, [Parameter(Mandatory)][string] $Kind)
    # Do not include the credential-bearing input in any validation error.
    $parsed = $null
    if (-not [Uri]::TryCreate($Connection, [UriKind]::Absolute, [ref] $parsed) -or
        $parsed.Scheme -notin @('postgres', 'postgresql') -or
        [string]::IsNullOrWhiteSpace($parsed.UserInfo) -or
        $parsed.Fragment -ne '' -or
        $parsed.AbsolutePath -notmatch '^/[A-Za-z0-9_][A-Za-z0-9_.-]*$') {
        throw 'Enter an absolute PostgreSQL connection URL with a username and one database name. URL-encode special characters in credentials.'
    }
    $databaseHost = $parsed.DnsSafeHost.Trim('[', ']').ToLowerInvariant()
    if ($Kind -eq 'Local') {
        if ($databaseHost -notin @('localhost', '127.0.0.1', '::1')) {
            throw 'Local requires localhost, 127.0.0.1 or ::1 exactly.'
        }
        if ($parsed.Query -notin @('', '?sslmode=disable')) {
            throw 'Local permits no query options other than sslmode=disable.'
        }
        $ssl = 'false'
        $safeConnection = $Connection
    }
    else {
        if ($databaseHost -notmatch '^ep-[a-z0-9-]+(?:\.[a-z0-9-]+)*\.neon\.tech$' -or
            $parsed.Port -notin @(-1, 5432)) {
            throw 'Neon requires a Neon endpoint (ep-...neon.tech) on PostgreSQL port 5432.'
        }
        $options = @{}
        foreach ($option in ($parsed.Query.TrimStart('?') -split '&')) {
            if ($option -eq '') { continue }
            if ($option -notmatch '^(sslmode=(require|verify-full)|channel_binding=require)$') {
                throw 'Neon permits only sslmode=require or verify-full and channel_binding=require.'
            }
            $parts = $option -split '=', 2
            if ($options.ContainsKey($parts[0])) { throw 'Duplicate connection option.' }
            $options[$parts[0]] = $parts[1]
        }
        # Certificate and hostname verification are mandatory.
        $builder = [UriBuilder]::new($parsed)
        $builder.Query = 'sslmode=verify-full'
        if ($options.ContainsKey('channel_binding')) {
            $builder.Query += '&channel_binding=require'
        }
        $safeConnection = $builder.Uri.AbsoluteUri
        $ssl = 'true'
    }
    $portLabel = if ($parsed.Port -eq -1) { 5432 } else { $parsed.Port }
    Write-Host ('Selected {0} database: {1}:{2}{3}' -f $Kind, $databaseHost, $portLabel, $parsed.AbsolutePath)
    return @{ Connection = $safeConnection; Ssl = $ssl }
}

function Get-AdminSeedSettings {
    # Parse dotenv data rather than evaluating it as PowerShell code.
    $filePath = Join-Path (Get-Location).Path '.env'
    & git check-ignore --quiet -- '.env'
    if ($LASTEXITCODE -ne 0) { throw 'The Admin settings must be in the gitignored local .env file.' }
    if (-not (Test-Path -LiteralPath $filePath -PathType Leaf)) {
        throw 'Create the local .env file and configure ADMIN_BOOTSTRAP_EMAIL, ADMIN_BOOTSTRAP_DISPLAY_NAME and ADMIN_BOOTSTRAP_PASSWORD.'
    }
    $item = Get-Item -LiteralPath $filePath -Force
    if ($item.Attributes -band [IO.FileAttributes]::ReparsePoint) {
        throw 'The local .env must be an ordinary file.'
    }
    $json = & node --input-type=module -e "import fs from 'node:fs'; import dotenv from 'dotenv'; const v=dotenv.parse(fs.readFileSync('.env')); process.stdout.write(JSON.stringify({AdminEmail:v.ADMIN_BOOTSTRAP_EMAIL??'',AdminDisplayName:v.ADMIN_BOOTSTRAP_DISPLAY_NAME??'',AdminPassword:v.ADMIN_BOOTSTRAP_PASSWORD??''}));"
    if ($LASTEXITCODE -ne 0) { throw 'Could not read local Admin settings; run npm ci first.' }
    try { $settings = $json | ConvertFrom-Json }
    catch { throw 'Could not parse local Admin settings.' }
    $json = $null
    return @{ FilePath = $filePath; Data = $settings }
}

function Invoke-BootstrapAdmin {
    param([Parameter(Mandatory)][hashtable] $Database)
    $settings = Get-AdminSeedSettings
    if ([string]::IsNullOrWhiteSpace($AdminEmail)) { $AdminEmail = $settings.Data.AdminEmail }
    if ([string]::IsNullOrWhiteSpace($AdminDisplayName)) { $AdminDisplayName = $settings.Data.AdminDisplayName }
    if ($null -eq $AdminPassword) {
        if ([string]::IsNullOrEmpty($settings.Data.AdminPassword)) { throw 'Set ADMIN_BOOTSTRAP_PASSWORD in your local .env.' }
        $AdminPassword = ConvertTo-SecureString $settings.Data.AdminPassword -AsPlainText -Force
    }
    if ([string]::IsNullOrWhiteSpace($AdminEmail)) { throw 'Set ADMIN_BOOTSTRAP_EMAIL in your local .env.' }
    if ([string]::IsNullOrWhiteSpace($AdminDisplayName)) { throw 'Set ADMIN_BOOTSTRAP_DISPLAY_NAME in your local .env.' }
    Write-Host ('Admin email: {0}' -f $AdminEmail)
    Write-Host ('Editable local Admin settings: {0}' -f $settings.FilePath)
    $settings.Data.AdminPassword = $null
    if ($AdminPassword.Length -lt 8 -or $AdminPassword.Length -gt 128) {
        throw 'Admin password must contain 8 to 128 characters.'
    }
    if ($Confirmation -cne 'CREATE_FIRST_ADMIN') { throw 'Admin bootstrap cancelled.' }

    $randomBytes = New-Object byte[] 32
    $rng = [Security.Cryptography.RandomNumberGenerator]::Create()
    try { $rng.GetBytes($randomBytes) } finally { $rng.Dispose() }
    $values = @{
        DATABASE_URL = $Database.Connection
        DATABASE_SCHEMA = 'dbo'
        DATABASE_SSL = $Database.Ssl
        NODE_ENV = 'development'
        EMAIL_DELIVERY_MODE = 'disabled'
        JWT_SECRET = [Convert]::ToBase64String($randomBytes)
        ADMIN_BOOTSTRAP_EMAIL = $AdminEmail
        ADMIN_BOOTSTRAP_DISPLAY_NAME = $AdminDisplayName
        ADMIN_BOOTSTRAP_PASSWORD = ConvertFrom-ProtectedValue $AdminPassword
        ADMIN_BOOTSTRAP_CONFIRM = $Confirmation
    }
    [Array]::Clear($randomBytes, 0, $randomBytes.Length)
    $previous = @{}
    try {
        foreach ($name in $values.Keys) {
            $previous[$name] = [Environment]::GetEnvironmentVariable($name, 'Process')
            [Environment]::SetEnvironmentVariable($name, [string] $values[$name], 'Process')
        }
        if ($env:OS -eq 'Windows_NT') {
            & npm.cmd run admin:bootstrap
        }
        else {
            # Same CLI as npm run admin:bootstrap; avoid tsx's Unix-only IPC listener.
            & node --import tsx src/cli/bootstrap-admin.ts
        }
        if ($LASTEXITCODE -ne 0) {
            throw "Admin bootstrap exited with code $LASTEXITCODE."
        }
        Write-Host 'Admin bootstrap completed. The same verified Admin now uses the configured password; unchanged credentials were not rewritten.'
    }
    finally {
        foreach ($name in $previous.Keys) {
            [Environment]::SetEnvironmentVariable($name, $previous[$name], 'Process')
        }
        $values.Clear()
    }
}

if ($null -eq $DatabaseUrl) {
    $DatabaseUrl = Read-Host 'PostgreSQL connection URL (including credentials)' -AsSecureString
}
$connection = $null
$database = $null
Push-Location (Join-Path $PSScriptRoot '..')
try {
    if (-not (Test-Path 'package.json') -or -not (Test-Path 'node_modules')) {
        throw 'Run npm ci in the VALRYDE API repository first.'
    }
    $connection = ConvertFrom-ProtectedValue $DatabaseUrl
    $database = Assert-DatabaseTarget -Connection $connection -Kind $Target
    switch ($Step) {
        'BootstrapAdmin' { Invoke-BootstrapAdmin -Database $database }
    }
}
finally {
    if ($null -ne $database) { $database.Clear() }
    $connection = $null
    Pop-Location
}
