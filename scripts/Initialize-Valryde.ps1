<#
.SYNOPSIS
Initializes explicitly selected VALRYDE database tasks.
.DESCRIPTION
BootstrapAdmin invokes the existing audited, transactional first-admin CLI.
An existing active verified Admin with the same email is left unchanged.
It never resets that account's password or upgrades a different account.
No .env file is created or modified. Connection and password values are
prompted securely and passed only through temporary process environment.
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
    [string] $Confirmation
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

function Invoke-BootstrapAdmin {
    param([Parameter(Mandatory)][hashtable] $Database)
    if ([string]::IsNullOrWhiteSpace($AdminEmail)) { $AdminEmail = Read-Host 'First Admin email' }
    if ([string]::IsNullOrWhiteSpace($AdminDisplayName)) { $AdminDisplayName = Read-Host 'First Admin display name' }
    if ($null -eq $AdminPassword) { $AdminPassword = Read-Host 'First Admin password (12-128 characters)' -AsSecureString }
    if ($AdminPassword.Length -lt 12 -or $AdminPassword.Length -gt 128) {
        throw 'Admin password must contain 12 to 128 characters.'
    }
    if ([string]::IsNullOrWhiteSpace($Confirmation)) {
        Write-Host 'This creates the first verified Admin only. It does not reset an existing password.'
        $Confirmation = Read-Host 'Type CREATE_FIRST_ADMIN to continue'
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
        Write-Host 'Admin bootstrap completed. If the account already existed, its original password remains unchanged.'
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
