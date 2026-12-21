$ErrorActionPreference = 'Stop'

function Write-LauncherDiagnostic([string]$packageDir, [string]$name, [string]$message) {
    # Called only on failures. Keep one bounded file; no monitoring or rotation task.
    if ($name -notin @('launcher-error.log','recovery.log')) { return }
    try {
        $directory = Join-Path $packageDir 'data\logs'
        [void][IO.Directory]::CreateDirectory($directory)
        $text = ([DateTime]::UtcNow.ToString('o') + ' ' + $message)
        $text = [regex]::Replace($text, '(?i)(Bearer\s+)[^\s"'']+', '$1[redacted]')
        if ($text.Length -gt 8000) { $text = $text.Substring(0,8000) }
        $bytes = [Text.Encoding]::UTF8.GetBytes($text + [Environment]::NewLine)
        $stream = [IO.File]::Open((Join-Path $directory $name),'OpenOrCreate','ReadWrite',([IO.FileShare]::ReadWrite -bor [IO.FileShare]::Delete))
        try {
            if ($stream.Length + $bytes.Length -gt 262144) { $stream.SetLength(0) }
            [void]$stream.Seek(0,[IO.SeekOrigin]::End)
            $stream.Write($bytes,0,$bytes.Length)
        } finally { $stream.Dispose() }
    } catch {}
}

function Read-LauncherText([string]$path) {
    # Status and preferences are atomically replaced by Node/native writers.
    # Share deletion as well as reads, so a status read cannot block a rename.
    $stream = [IO.File]::Open($path,[IO.FileMode]::Open,[IO.FileAccess]::Read,([IO.FileShare]::ReadWrite -bor [IO.FileShare]::Delete))
    $reader = [IO.StreamReader]::new($stream,[Text.Encoding]::UTF8,$true)
    try { return $reader.ReadToEnd() } finally { $reader.Dispose() }
}
function Get-EnvValues([string]$path) {
    if (-not (Test-Path -LiteralPath $path)) { throw "Missing settings file: $path" }
    $values = @{}
    foreach ($line in [System.IO.File]::ReadAllLines($path, [System.Text.Encoding]::UTF8)) {
        if (-not $line.Trim() -or $line.TrimStart().StartsWith('#')) { continue }
        $equals = $line.IndexOf('=')
        if ($equals -le 0) { continue }
        $name = $line.Substring(0, $equals).Trim()
        $value = $line.Substring($equals + 1).Trim()
        $values[$name] = $value
    }
    return $values
}

function Get-ExistingOfficialProxy {
    # Read the current environment/system settings; do not configure a VPN or port.
    foreach ($name in @('HTTPS_PROXY','https_proxy','ALL_PROXY','all_proxy')) {
        $value = [Environment]::GetEnvironmentVariable($name)
        if ($value -and $value -match '^https?://') { return $value }
    }
    $uri = [Uri]'https://chatgpt.com'
    try {
        $proxy = [Net.WebRequest]::DefaultWebProxy.GetProxy($uri)
        if ($proxy -and $proxy.AbsoluteUri -ne $uri.AbsoluteUri) { return $proxy.AbsoluteUri.TrimEnd('/') }
    } catch {}
    return ''
}

function Get-UserApiSettings([string]$packageDir) {
    $envFile = Join-Path $packageDir 'data\.env'
    $values = if (Test-Path -LiteralPath $envFile) { Get-EnvValues $envFile } else { @{} }
    $file = Join-Path $packageDir 'data\providers.json'
    if (Test-Path -LiteralPath $file) {
        $saved = (Read-LauncherText $file) | ConvertFrom-Json
        $provider = @($saved.providers | Where-Object { $_.id -eq $saved.preferredProviderId -and $_.enabled -ne $false }) | Select-Object -First 1
        if ($provider) { $values['BASE_URL'] = [string]$provider.baseUrl; $values['API_KEY'] = [string]$provider.apiKey }
    }
    return $values
}
function Assert-LauncherApiConfigured([string]$packageDir) {
    $values = Get-UserApiSettings $packageDir
    if (-not $values['BASE_URL'] -or -not $values['API_KEY']) {
        throw '尚未配置 API。请打开安装目录中的“控制台”，填写 API 地址和 Key，保存后重新打开 API 入口。'
    }
}

function Normalize-BaseUrl([string]$value) {
    $url = $value.Trim().TrimEnd('/')
    $url = [regex]::Replace($url, '(?i)/(?:models|responses(?:/compact)?|(?:chat/)?completions|images/(?:generations|edits))$', '')
    if ($url -match '^(?:localhost|127\.0\.0\.1|\[::1\])(?::\d+)?(?:/|$)') { $url = 'http://' + $url }
    elseif ($url -match '^[\w.-]+\.[\w-]+(?::\d+)?(?:/|$)') { $url = 'https://' + $url }
    $uri = $null
    if (-not [System.Uri]::TryCreate($url, [System.UriKind]::Absolute, [ref]$uri) -or
        $uri.Scheme -notin @('http', 'https') -or $uri.UserInfo -or $uri.Query -or $uri.Fragment) {
        throw 'Enter an http:// or https:// API base URL without a query string.'
    }
    if (-not $uri.AbsolutePath -or $uri.AbsolutePath -eq '/') { $url += '/v1' }
    return $url
}

function Write-Utf8File([string]$path, [string]$content) {
    if ((Test-Path -LiteralPath $path) -and (Read-LauncherText $path) -ceq $content) { return }
    $directory = Split-Path -Parent $path
    if (-not (Test-Path -LiteralPath $directory)) {
        [void](New-Item -ItemType Directory -Path $directory -Force)
    }
    $tempPath = Join-Path $directory ('write-' + [guid]::NewGuid().ToString('N') + '.tmp')
    $backupPath = Join-Path $directory ('backup-' + [guid]::NewGuid().ToString('N') + '.tmp')
    try {
        [System.IO.File]::WriteAllText($tempPath, $content, (New-Object System.Text.UTF8Encoding($false)))
        if (Test-Path -LiteralPath $path) {
            [System.IO.File]::Replace($tempPath, $path, $backupPath)
        } else {
            [System.IO.File]::Move($tempPath, $path)
        }
    } finally {
        if (Test-Path -LiteralPath $tempPath) { Remove-Item -LiteralPath $tempPath }
        if (Test-Path -LiteralPath $backupPath) { Remove-Item -LiteralPath $backupPath }
    }
}

function Get-GatewayModelIds([string]$baseUrl, [string]$apiKey) {
    $request = [System.Net.HttpWebRequest][System.Net.WebRequest]::Create($baseUrl.TrimEnd('/') + '/models')
    $request.Method = 'GET'
    $request.Timeout = 15000
    $request.Accept = 'application/json'
    $request.Headers['Authorization'] = 'Bearer ' + $apiKey
    $response = $null
    $reader = $null
    try {
        $response = $request.GetResponse()
        $reader = New-Object System.IO.StreamReader($response.GetResponseStream(), `
            (New-Object System.Text.UTF8Encoding($false, $true)), $true)
        $data = $reader.ReadToEnd() | ConvertFrom-Json
    } finally {
        if ($reader) { $reader.Dispose() }
        if ($response) { $response.Dispose() }
    }
    $ids = @($data.data | ForEach-Object { if ($null -ne $_) { [string]$_.id } } |
        Where-Object { $_ -and $_.Trim() } | Select-Object -Unique)
    if ($ids.Count -eq 0) { throw 'The gateway returned no model IDs.' }
    return $ids
}

function Quote-TomlString([string]$value) {
    return ($value | ConvertTo-Json -Compress)
}
