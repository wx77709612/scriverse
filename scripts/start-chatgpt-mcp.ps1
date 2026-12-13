param(
  [switch]$Help,
  # 兼容已保存的旧启动命令，构建始终由脚本自动判断。
  [switch]$SkipBuild,
  [switch]$DoctorOnly,
  [string]$TunnelClientPath,
  [string]$TunnelProfile
)

Set-StrictMode -Version Latest
$ErrorActionPreference = "Stop"

function Show-Help {
  @(
    "Start Scriverse, the ChatGPT Secure MCP Tunnel, and configured Tailscale access."
    ""
    "Usage:"
    "  npm run chatgpt:start"
    "  Builds automatically when the source or build inputs change."
    ""
    "Diagnostics:"
    "  npm run chatgpt:start -- -DoctorOnly"
    ""
    "Required .env.local variables:"
    "  SCRIVERSE_BASE_URL"
    "  SCRIVERSE_API_KEY"
    "  CONTROL_PLANE_API_KEY"
    ""
    "Optional .env.local variables:"
    "  TUNNEL_CLIENT_PATH       Full path to tunnel-client.exe"
    "  TUNNEL_CLIENT_PROFILE    Tunnel Client profile; default: scriverse-local"
    "  TUNNEL_CLIENT_PROFILE_FILE  Full path to the profile YAML file"
    "  SCRIVERSE_PHONE_HTTPS_PORT  Optional private Tailscale Serve port, e.g. 8444"
    "  Mobile access is limited to the Tailscale account signed in on this host."
    ""
    "Default Tunnel Client path:"
    "  F:\Tool\Tunnel Client\tunnel-client.exe"
    ""
    "After changing MCP tools, rerun this command, refresh the ChatGPT plugin, and start a new chat."
  ) -join [Environment]::NewLine
}

if ($Help) {
  Show-Help
  exit 0
}

function Import-DotEnvFile {
  param([Parameter(Mandatory = $true)][string]$Path)

  if (-not (Test-Path -LiteralPath $Path -PathType Leaf)) {
    throw "$Path was not found. Create .env.local and add the required keys."
  }

  foreach ($rawLine in Get-Content -LiteralPath $Path -Encoding UTF8) {
    $line = $rawLine.Trim()
    if (-not $line -or $line.StartsWith("#")) {
      continue
    }
    if ($line.StartsWith("export ")) {
      $line = $line.Substring(7).TrimStart()
    }

    $separator = $line.IndexOf("=")
    if ($separator -le 0) {
      continue
    }

    $name = $line.Substring(0, $separator).Trim()
    if ($name -notmatch '^[A-Za-z_][A-Za-z0-9_]*$') {
      continue
    }

    $value = $line.Substring($separator + 1).Trim()
    if ($value.Length -ge 2) {
      $first = $value[0]
      $last = $value[$value.Length - 1]
      if (($first -eq '"' -and $last -eq '"') -or ($first -eq "'" -and $last -eq "'")) {
        $value = $value.Substring(1, $value.Length - 2)
      }
    }
    [Environment]::SetEnvironmentVariable($name, $value, "Process")
  }
}

function Get-RequiredEnvironmentValue {
  param([Parameter(Mandatory = $true)][string]$Name)

  $value = [Environment]::GetEnvironmentVariable($Name, "Process")
  if ([string]::IsNullOrWhiteSpace($value)) {
    throw ".env.local is missing $Name. Add it and try again. Secret values are never printed."
  }
  return $value
}

function Test-HttpEndpoint {
  param([Parameter(Mandatory = $true)][string]$Url)

  try {
    $response = Invoke-WebRequest -Uri $Url -UseBasicParsing -TimeoutSec 2
    return $response.StatusCode -ge 200 -and $response.StatusCode -lt 300
  } catch {
    return $false
  }
}

function Test-ScriverseBuildRequired {
  param([string]$ProjectRoot)

  if (-not (Test-Path -LiteralPath (Join-Path $ProjectRoot "dist\public\index.html") -PathType Leaf)) { return $true }
  $outputs = @("dist\scriverse-mcp-server.js", "dist\server.js")
  $outputTimes = foreach ($relativePath in $outputs) {
    $path = Join-Path $ProjectRoot $relativePath
    if (-not (Test-Path -LiteralPath $path -PathType Leaf)) { return $true }
    (Get-Item -LiteralPath $path).LastWriteTimeUtc
  }
  $oldestOutput = $outputTimes | Sort-Object | Select-Object -First 1
  $inputs = @("package.json", "package-lock.json", "tsconfig.json", "tsconfig.build.json", "scripts\copy-public.mjs")
  foreach ($relativePath in $inputs) {
    $path = Join-Path $ProjectRoot $relativePath
    if ((Get-Item -LiteralPath $path).LastWriteTimeUtc -gt $oldestOutput) { return $true }
  }
  $sourceRoot = Join-Path $ProjectRoot "src"
  $changedSource = Get-ChildItem -LiteralPath $sourceRoot -Recurse -Force |
    Where-Object { $_.LastWriteTimeUtc -gt $oldestOutput } | Select-Object -First 1
  return ($null -ne $changedSource -or (Get-Item -LiteralPath $sourceRoot).LastWriteTimeUtc -gt $oldestOutput)
}

function Stop-OwnedProcess {
  param([System.Diagnostics.Process]$Process, [string]$Name = "Scriverse")

  if ($null -eq $Process) {
    return
  }
  try {
    if (-not $Process.HasExited) {
      Stop-Process -Id $Process.Id -Force
      $Process.WaitForExit(5000) | Out-Null
    }
  } catch {
    Write-Warning "Could not stop the $Name process started by this script (PID $($Process.Id)). Check it manually."
  }
}

function Read-TailscaleJson {
  param([string]$TailscalePath, [string[]]$Command)

  $output = & $TailscalePath @Command 2>$null
  if ($LASTEXITCODE -ne 0) {
    throw "Could not read Tailscale status. Check that Tailscale is connected and that this Windows account can manage Serve."
  }
  return ($output -join "`n" | ConvertFrom-Json)
}

function Get-ServeConfigurations {
  param([PSObject]$Config)

  if ($null -eq $Config) { return }
  $Config
  $foreground = $Config.PSObject.Properties["Foreground"]
  if ($null -ne $foreground -and $null -ne $foreground.Value) {
    $foreground.Value.PSObject.Properties | ForEach-Object { $_.Value }
  }
}

function Get-PhoneConfiguration {
  param([int]$HttpsPort, [int]$BackendPort)

  $tailscalePath = (Get-Command tailscale.exe -ErrorAction Stop).Source
  $status = Read-TailscaleJson -TailscalePath $tailscalePath -Command @("status", "--json")
  $dnsName = if ($status.BackendState -eq "Running") { ([string]$status.Self.DNSName).TrimEnd('.') }
  if ($dnsName -notmatch '^[a-z0-9][a-z0-9.-]*\.ts\.net$') {
    throw "Connect Tailscale before starting Scriverse phone access."
  }
  $owner = $status.User.PSObject.Properties[[string]$status.Self.UserID]
  if ($null -eq $owner -or [string]::IsNullOrWhiteSpace($owner.Value.LoginName)) {
    throw "Tailscale did not report the signed-in account for this host."
  }
  return @{
    port = $BackendPort
    origin = "https://${dnsName}:$HttpsPort"
    login = $owner.Value.LoginName
    username = "Xenia"
  }
}

function Start-PhoneAccess {
  param([hashtable]$PhoneConfiguration, [string]$LogDirectory)

  $BaseUrl = "http://127.0.0.1:$($PhoneConfiguration.port)"
  $curlPath = (Get-Command curl.exe -ErrorAction Stop).Source
  $probe = & $curlPath --noproxy '*' --silent --max-time 3 "$BaseUrl/api/health"
  if ($LASTEXITCODE -ne 0 -or ($probe | ConvertFrom-Json).error.code -ne 'PHONE_ACCESS_DENIED') {
    throw "The protected Scriverse phone listener did not return its authorization check."
  }
  $tailscalePath = (Get-Command tailscale.exe -ErrorAction Stop).Source
  $publicUri = [Uri]$PhoneConfiguration.origin
  $HttpsPort = $publicUri.Port
  $endpoint = $publicUri.Authority
  $config = Read-TailscaleJson -TailscalePath $tailscalePath -Command @("serve", "status", "--json")
  foreach ($entry in (Get-ServeConfigurations -Config $config)) {
    foreach ($section in @("TCP", "Web", "AllowFunnel")) {
      $mappings = $entry.PSObject.Properties[$section]
      if ($null -ne $mappings -and $null -ne $mappings.Value -and ($mappings.Value.PSObject.Properties.Name -match "(^|:)$HttpsPort$")) {
        throw "Tailscale port $HttpsPort already has a mapping. Select an unused SCRIVERSE_PHONE_HTTPS_PORT."
      }
    }
  }

  $phoneErrorLog = Join-Path $LogDirectory "phone-serve.stderr.log"
  $proxyOptions = @{
    FilePath = $tailscalePath
    ArgumentList = @("serve", "--https=$HttpsPort", $BaseUrl)
    PassThru = $true
    WindowStyle = "Hidden"
    RedirectStandardOutput = Join-Path $LogDirectory "phone-serve.stdout.log"
    RedirectStandardError = $phoneErrorLog
  }
  $proxy = Start-Process @proxyOptions
  try {
    for ($attempt = 0; $attempt -lt 30; $attempt += 1) {
      if ($proxy.HasExited) { throw "Tailscale Serve stopped. See $phoneErrorLog." }
      $currentConfig = Read-TailscaleJson -TailscalePath $tailscalePath -Command @("serve", "status", "--json")
      foreach ($entry in (Get-ServeConfigurations -Config $currentConfig)) {
        $web = $entry.PSObject.Properties["Web"]
        if ($null -eq $web -or $null -eq $web.Value) { continue }
        $mapping = $web.Value.PSObject.Properties[$endpoint]
        if ($null -eq $mapping) { continue }
        $rootHandler = $mapping.Value.Handlers.PSObject.Properties["/"]
        if ($null -ne $rootHandler -and ([string]$rootHandler.Value.Proxy).TrimEnd('/') -eq $BaseUrl) {
          return @{ Process = $proxy; Url = "https://$endpoint/" }
        }
      }
      Start-Sleep -Milliseconds 500
    }
    throw "The private phone route did not become ready. See $phoneErrorLog."
  } catch {
    Stop-OwnedProcess -Process $proxy -Name "Tailscale Serve"
    throw
  }
}

function Watch-PhoneBackend {
  param([System.Diagnostics.Process]$Backend, [System.Diagnostics.Process]$Proxy)

  Start-Job -ArgumentList @($Backend.Id, $Backend.StartTime, $Proxy.Id, $Proxy.StartTime) -ScriptBlock {
    param($BackendId, $BackendStarted, $ProxyId, $ProxyStarted)

    $proxy = Get-Process -Id $ProxyId -ErrorAction SilentlyContinue
    if ($null -eq $proxy -or $proxy.StartTime -ne $ProxyStarted) { return }
    $backend = Get-Process -Id $BackendId -ErrorAction SilentlyContinue
    if ($null -ne $backend -and $backend.StartTime -eq $BackendStarted) { $backend.WaitForExit() }
    if (-not $proxy.HasExited) { $proxy.Kill() }
  }
}

$projectRoot = Split-Path -Parent $PSScriptRoot
$envFile = Join-Path $projectRoot ".env.local"
$ownedServer = $null
$phoneAccess = $null
$phoneBackendWatch = $null

try {
  Import-DotEnvFile -Path $envFile

  $scriverseBaseUrl = (Get-RequiredEnvironmentValue -Name "SCRIVERSE_BASE_URL").TrimEnd("/")
  Get-RequiredEnvironmentValue -Name "SCRIVERSE_API_KEY" | Out-Null
  Get-RequiredEnvironmentValue -Name "CONTROL_PLANE_API_KEY" | Out-Null

  $phonePort = 0
  $phoneConfiguration = $null
  Remove-Item Env:SCRIVERSE_PHONE_ACCESS -ErrorAction SilentlyContinue
  $phonePortSetting = [Environment]::GetEnvironmentVariable("SCRIVERSE_PHONE_HTTPS_PORT", "Process")
  if (-not $DoctorOnly -and -not [string]::IsNullOrWhiteSpace($phonePortSetting)) {
    if (-not [int]::TryParse($phonePortSetting, [ref]$phonePort) -or $phonePort -lt 1 -or $phonePort -gt 65535) {
      throw "SCRIVERSE_PHONE_HTTPS_PORT must be between 1 and 65535."
    }
    $phoneBaseUri = [Uri]$scriverseBaseUrl
    $phoneBackendPort = 13220
    if ($phoneBaseUri.Scheme -ne "http" -or $phoneBaseUri.Host -ne "127.0.0.1" -or $phoneBaseUri.AbsolutePath -ne "/" -or $phoneBaseUri.Query -or $phoneBaseUri.Fragment -or $phoneBaseUri.UserInfo -or $phoneBaseUri.Port -in @($phonePort, $phoneBackendPort) -or $phonePort -in @(443, $phoneBackendPort)) {
      throw "Phone access requires SCRIVERSE_BASE_URL to be an HTTP loopback origin on a different port."
    }
    try {
      $phoneConfiguration = Get-PhoneConfiguration -HttpsPort $phonePort -BackendPort $phoneBackendPort
      $env:SCRIVERSE_PHONE_ACCESS = $phoneConfiguration | ConvertTo-Json -Compress
    } catch {
      Write-Warning "Phone access was not enabled: $($_.Exception.Message)"
    }
  }

  if ([string]::IsNullOrWhiteSpace($TunnelClientPath)) {
    $TunnelClientPath = [Environment]::GetEnvironmentVariable("TUNNEL_CLIENT_PATH", "Process")
  }
  if ([string]::IsNullOrWhiteSpace($TunnelClientPath)) {
    $TunnelClientPath = "F:\Tool\Tunnel Client\tunnel-client.exe"
  }
  if ([string]::IsNullOrWhiteSpace($TunnelProfile)) {
    $TunnelProfile = [Environment]::GetEnvironmentVariable("TUNNEL_CLIENT_PROFILE", "Process")
  }
  if ([string]::IsNullOrWhiteSpace($TunnelProfile)) {
    $TunnelProfile = "scriverse-local"
  }

  if (-not (Test-Path -LiteralPath $TunnelClientPath -PathType Leaf)) {
    throw "Tunnel Client was not found at $TunnelClientPath. Set TUNNEL_CLIENT_PATH in .env.local."
  }

  $tunnelProfileFile = [Environment]::GetEnvironmentVariable("TUNNEL_CLIENT_PROFILE_FILE", "Process")
  if ([string]::IsNullOrWhiteSpace($tunnelProfileFile)) {
    $profileCandidates = @()
    $profileDirectory = [Environment]::GetEnvironmentVariable("TUNNEL_CLIENT_PROFILE_DIR", "Process")
    if (-not [string]::IsNullOrWhiteSpace($profileDirectory)) {
      $profileCandidates += Join-Path $profileDirectory "$TunnelProfile.yaml"
    }
    if (-not [string]::IsNullOrWhiteSpace($env:APPDATA)) {
      $profileCandidates += Join-Path $env:APPDATA "tunnel-client\$TunnelProfile.yaml"
    }
    if (-not [string]::IsNullOrWhiteSpace($env:USERPROFILE)) {
      $profileCandidates += Join-Path $env:USERPROFILE ".config\tunnel-client\$TunnelProfile.yaml"
    }
    $tunnelProfileFile = $profileCandidates |
      Where-Object { Test-Path -LiteralPath $_ -PathType Leaf } |
      Select-Object -First 1
  }
  if ([string]::IsNullOrWhiteSpace($tunnelProfileFile) -or -not (Test-Path -LiteralPath $tunnelProfileFile -PathType Leaf)) {
    throw "Tunnel profile '$TunnelProfile' was not found. Set TUNNEL_CLIENT_PROFILE_FILE in .env.local."
  }

  if (Test-ScriverseBuildRequired -ProjectRoot $projectRoot) {
    Write-Host "[1/4] Build is missing or out of date. Building dist..."
    Push-Location $projectRoot
    try {
      & npm.cmd run build
      if ($LASTEXITCODE -ne 0) {
        throw "npm run build failed with exit code $LASTEXITCODE."
      }
    } finally {
      Pop-Location
    }
  } else {
    Write-Host "[1/4] dist is current. Skipping build."
  }

  $healthUrl = "$scriverseBaseUrl/api/health"
  $logDirectory = Join-Path $projectRoot ".tmp\chatgpt-mcp"
  if (Test-HttpEndpoint -Url $healthUrl) {
    Write-Host "[2/4] Reusing the running Scriverse service."
  } else {
    $baseUri = [Uri]$scriverseBaseUrl
    if ($baseUri.Host -notin @("127.0.0.1", "localhost", "::1")) {
      throw "SCRIVERSE_BASE_URL is not local and its health check failed: $healthUrl"
    }

    $nodePath = (Get-Command node.exe -ErrorAction Stop).Source
    New-Item -ItemType Directory -Path $logDirectory -Force | Out-Null
    $stdoutLog = Join-Path $logDirectory "scriverse-server.stdout.log"
    $stderrLog = Join-Path $logDirectory "scriverse-server.stderr.log"

    Write-Host "[2/4] Starting the local Scriverse service..."
    $ownedServer = Start-Process `
      -FilePath $nodePath `
      -ArgumentList @("--env-file-if-exists=.env.local", "dist/server.js") `
      -WorkingDirectory $projectRoot `
      -PassThru `
      -WindowStyle Hidden `
      -RedirectStandardOutput $stdoutLog `
      -RedirectStandardError $stderrLog

    $ready = $false
    for ($attempt = 0; $attempt -lt 60; $attempt += 1) {
      if ($ownedServer.HasExited) {
        throw "The local Scriverse service failed to start. See $stderrLog"
      }
      if (Test-HttpEndpoint -Url $healthUrl) {
        $ready = $true
        break
      }
      Start-Sleep -Milliseconds 500
      $ownedServer.Refresh()
    }
    if (-not $ready) {
      throw "The local Scriverse service was not ready after 30 seconds. See $stderrLog"
    }
    Write-Host "      Local service ready: $healthUrl"
  }

  if (Test-HttpEndpoint -Url "http://127.0.0.1:8080/readyz") {
    throw "Another Tunnel Client is already running. If ChatGPT shows stale tools, stop it and rerun this command."
  }

  Write-Host "[3/4] Checking Tunnel configuration and access..."
  & $TunnelClientPath doctor --profile-file $tunnelProfileFile --explain
  if ($LASTEXITCODE -ne 0) {
    throw "Tunnel Client doctor failed with exit code $LASTEXITCODE. Fix the FAILED_CHECKS shown above."
  }

  if ($DoctorOnly) {
    Write-Host "[4/4] Checks passed. DoctorOnly mode does not keep the Tunnel connected."
    exit 0
  }

  if ($null -ne $phoneConfiguration) {
    try {
      if ($null -eq $ownedServer) { throw "This command reused an existing Scriverse process. Stop that instance and run this same command to start Scriverse with phone access." }
      $phoneAccess = Start-PhoneAccess -PhoneConfiguration $phoneConfiguration -LogDirectory $logDirectory
      $phoneBackendWatch = Watch-PhoneBackend -Backend $ownedServer -Proxy $phoneAccess.Process
      Write-Host "      Scriverse on authorized mobile devices: $($phoneAccess.Url)"
    } catch {
      if ($null -ne $phoneAccess) { Stop-OwnedProcess -Process $phoneAccess.Process -Name "Tailscale Serve" }
      Write-Warning "Phone access was not started: $($_.Exception.Message)"
    }
  }
  Write-Host "[4/4] Connecting ChatGPT. Keep this window open; press Ctrl+C to stop."
  Write-Host "      After MCP tool changes, refresh the ChatGPT plugin and start a new chat."
  & $TunnelClientPath run --profile-file $tunnelProfileFile
  if ($LASTEXITCODE -ne 0) {
    throw "Tunnel Client exited with code $LASTEXITCODE."
  }
} catch {
  Write-Error $_.Exception.Message
  exit 1
} finally {
  if ($null -ne $phoneAccess) { Stop-OwnedProcess -Process $phoneAccess.Process -Name "Tailscale Serve" }
  if ($null -ne $phoneBackendWatch) { Remove-Job -Job $phoneBackendWatch -Force -ErrorAction SilentlyContinue }
  Stop-OwnedProcess -Process $ownedServer
}
