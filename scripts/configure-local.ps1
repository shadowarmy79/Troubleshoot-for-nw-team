param(
    [string]$DefaultUsername = 'admin001'
)

$enteredUsername = Read-Host "Administrator username [$DefaultUsername]"
$username = if ([string]::IsNullOrWhiteSpace($enteredUsername)) { $DefaultUsername } else { $enteredUsername.Trim() }

if ($username -notmatch '^[A-Za-z0-9._-]{1,64}$') {
    throw 'Username must be 1-64 characters using letters, numbers, dots, underscores or hyphens.'
}

$securePassword = Read-Host 'Administrator password' -AsSecureString
$secureConfirmation = Read-Host 'Confirm administrator password' -AsSecureString
$passwordPointer = [Runtime.InteropServices.Marshal]::SecureStringToBSTR($securePassword)
$confirmationPointer = [Runtime.InteropServices.Marshal]::SecureStringToBSTR($secureConfirmation)

try {
    $plainPassword = [Runtime.InteropServices.Marshal]::PtrToStringBSTR($passwordPointer)
    $plainConfirmation = [Runtime.InteropServices.Marshal]::PtrToStringBSTR($confirmationPointer)
    if ($plainPassword.Length -lt 12) {
        throw 'Password must contain at least 12 characters.'
    }
    if ($plainPassword -cne $plainConfirmation) {
        throw 'Passwords do not match.'
    }

    $passwordBytes = [Text.Encoding]::UTF8.GetBytes($plainPassword)
    $sha256 = [Security.Cryptography.SHA256]::Create()
    $hashBytes = $sha256.ComputeHash($passwordBytes)
    $passwordHash = -join ($hashBytes | ForEach-Object { $_.ToString('x2') })

    $projectRoot = Split-Path -Parent $PSScriptRoot
    $configPath = Join-Path $projectRoot '.env.local'
    $encoding = New-Object Text.UTF8Encoding($false)
    [IO.File]::WriteAllLines($configPath, @(
        "ADMIN_USERNAME=$username",
        "ADMIN_PASSWORD_SHA256=$passwordHash",
        'SESSION_TTL_MINUTES=60',
        'HOST=127.0.0.1',
        'PORT=3000',
        'COMMAND_TIMEOUT_SECONDS=300',
        'COMMAND_MAX_OUTPUT_BYTES=5242880',
        'MAX_CONCURRENT_COMMANDS=4'
    ), $encoding)

    Write-Host "Local credentials saved to $configPath"
    Write-Host 'The file is ignored by Git and contains only a username and password hash.'
}
finally {
    if ($passwordBytes) { [Array]::Clear($passwordBytes, 0, $passwordBytes.Length) }
    $plainPassword = $null
    $plainConfirmation = $null
    if ($sha256) { $sha256.Dispose() }
    [Runtime.InteropServices.Marshal]::ZeroFreeBSTR($passwordPointer)
    [Runtime.InteropServices.Marshal]::ZeroFreeBSTR($confirmationPointer)
}
