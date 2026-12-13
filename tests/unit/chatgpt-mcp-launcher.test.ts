import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { describe, expect, test } from 'vitest';

const projectRoot = path.resolve(import.meta.dirname, '../..');

describe('ChatGPT MCP launcher', () => {
  test('exposes a documented npm entry point', () => {
    const packageJson = JSON.parse(readFileSync(path.join(projectRoot, 'package.json'), 'utf8')) as {
      scripts?: Record<string, string>;
    };

    expect(packageJson.scripts?.['chatgpt:start']).toBe(
      'powershell -NoProfile -ExecutionPolicy Bypass -File scripts/start-chatgpt-mcp.ps1',
    );
  });

  test.skipIf(process.platform !== 'win32')('prints help without starting local services', () => {
    const result = spawnSync(
      'powershell',
      [
        '-NoProfile',
        '-ExecutionPolicy',
        'Bypass',
        '-File',
        path.join(projectRoot, 'scripts', 'start-chatgpt-mcp.ps1'),
        '-Help',
      ],
      { cwd: projectRoot, encoding: 'utf8' },
    );

    expect(result.status, result.stderr).toBe(0);
    expect(result.stdout).toContain('npm run chatgpt:start');
    expect(result.stdout).toContain('Builds automatically');
    expect(result.stdout).not.toContain('-SkipBuild');
    expect(result.stdout).toContain('SCRIVERSE_API_KEY');
    expect(result.stdout).toContain('CONTROL_PLANE_API_KEY');
    expect(result.stdout).toContain('TUNNEL_CLIENT_PATH');
    expect(result.stdout).toContain('SCRIVERSE_PHONE_HTTPS_PORT');
  });

  test.skipIf(process.platform !== 'win32')('automatically rebuilds for missing output, UI changes, and build input changes', () => {
    const fixture = mkdtempSync(path.join(projectRoot, '.launcher-build-test-'));
    try {
      for (const relative of [
        'src/public/index.html', 'dist/public/index.html', 'dist/server.js', 'dist/scriverse-mcp-server.js',
        'package.json', 'package-lock.json', 'tsconfig.json', 'tsconfig.build.json', 'scripts/copy-public.mjs',
      ]) {
        const file = path.join(fixture, relative);
        mkdirSync(path.dirname(file), { recursive: true });
        writeFileSync(file, '');
      }
      const invocation = `
        $ErrorActionPreference = 'Stop'
        $file = Join-Path (Get-Location).Path 'scripts/start-chatgpt-mcp.ps1'
        $tokens = $null; $errors = $null
        $ast = [System.Management.Automation.Language.Parser]::ParseFile($file, [ref]$tokens, [ref]$errors)
        if ($errors.Count) { throw $errors[0] }
        $function = $ast.Find({ param($node) $node -is [System.Management.Automation.Language.FunctionDefinitionAst] -and $node.Name -eq 'Test-ScriverseBuildRequired' }, $false)
        . ([scriptblock]::Create($function.Extent.Text))
        $root = $env:SCRIVERSE_LAUNCHER_TEST_ROOT
        $old = [DateTime]::UtcNow.AddDays(-2)
        $built = $old.AddDays(1)
        Get-ChildItem -LiteralPath $root -Recurse | ForEach-Object { $_.LastWriteTimeUtc = $old }
        Get-ChildItem -LiteralPath (Join-Path $root 'dist') -File | ForEach-Object { $_.LastWriteTimeUtc = $built }
        if (Test-ScriverseBuildRequired -ProjectRoot $root) { throw 'A current build should be reused' }
        $html = Get-Item -LiteralPath (Join-Path $root 'src/public/index.html')
        $html.LastWriteTimeUtc = $built.AddHours(1)
        if (-not (Test-ScriverseBuildRequired -ProjectRoot $root)) { throw 'An HTML change should trigger a build' }
        $html.LastWriteTimeUtc = $old
        $lock = Get-Item -LiteralPath (Join-Path $root 'package-lock.json')
        $lock.LastWriteTimeUtc = $built.AddHours(1)
        if (-not (Test-ScriverseBuildRequired -ProjectRoot $root)) { throw 'A dependency change should trigger a build' }
        $lock.LastWriteTimeUtc = $old
        Remove-Item -LiteralPath (Join-Path $root 'dist/public/index.html')
        if (-not (Test-ScriverseBuildRequired -ProjectRoot $root)) { throw 'Missing UI output should trigger a build' }
      `;
      const result = spawnSync('powershell', ['-NoProfile', '-EncodedCommand', Buffer.from(invocation, 'utf16le').toString('base64')], {
        cwd: projectRoot,
        env: { ...process.env, SCRIVERSE_LAUNCHER_TEST_ROOT: fixture },
        encoding: 'utf8',
      });
      expect(result.status, result.stderr).toBe(0);
    } finally {
      rmSync(fixture, { recursive: true, force: true });
    }
  });

  test.skipIf(process.platform !== 'win32').each([
    ['unknown-account', 'Tailscale did not report the signed-in account for this host'],
    ['unprotected-listener', 'The protected Scriverse phone listener did not return its authorization check'],
    ['port-occupied', 'Tailscale port 8444 already has a mapping'],
    ['available', 'https://scriverse.test.ts.net:8444/'],
  ])('checks phone access before printing the URL when %s', (scenario, expected) => {
    const invocation = `
      Set-StrictMode -Version Latest
      $ErrorActionPreference = 'Stop'
      $file = Join-Path (Get-Location).Path 'scripts/start-chatgpt-mcp.ps1'
      $tokens = $null; $parseErrors = $null
      $ast = [System.Management.Automation.Language.Parser]::ParseFile($file, [ref]$tokens, [ref]$parseErrors)
      if ($parseErrors.Count) { throw $parseErrors[0] }
      foreach ($name in @('Start-PhoneAccess', 'Get-ServeConfigurations', 'Get-PhoneConfiguration')) {
        $function = $ast.Find({param($node) $node -is [System.Management.Automation.Language.FunctionDefinitionAst] -and $node.Name -eq $name}, $false)
        . ([scriptblock]::Create($function.Extent.Text))
      }
      $scenario = '${scenario}'
      $script:proxyStarted = $false
      function Mock-PhoneProbe {
        $global:LASTEXITCODE = 0
        if ($scenario -eq 'unprotected-listener') { return '{"error":{"code":"OTHER_SERVER"}}' }
        '{"error":{"code":"PHONE_ACCESS_DENIED"}}'
      }
      function Get-Command {
        param($Name, $ErrorAction)
        [pscustomobject]@{ Source = $(if ($Name -eq 'curl.exe') { 'Mock-PhoneProbe' } else { 'tailscale.exe' }) }
      }
      function Read-TailscaleJson {
        param($TailscalePath, $Command)
        if ($Command[0] -eq 'status') {
          if ($scenario -eq 'unknown-account') {
            return ConvertFrom-Json '{"BackendState":"Running","Self":{"DNSName":"scriverse.test.ts.net.","UserID":1},"User":{}}'
          }
          return ConvertFrom-Json '{"BackendState":"Running","Self":{"DNSName":"scriverse.test.ts.net.","UserID":1},"User":{"1":{"LoginName":"author@example.invalid"}}}'
        }
        if ($scenario -eq 'port-occupied') {
          return ConvertFrom-Json '{"Foreground":{"other":{"TCP":{"8444":{"HTTPS":true}}}}}'
        }
        if ($script:proxyStarted) {
          return ConvertFrom-Json '{"Foreground":{"phone":{"Web":{"scriverse.test.ts.net:8444":{"Handlers":{"/":{"Proxy":"http://127.0.0.1:13220"}}}}}}}'
        }
        return ConvertFrom-Json '{"TCP":{"8443":{"HTTPS":true}}}'
      }
      function Start-Process {
        param($FilePath, $ArgumentList, [switch]$PassThru, $WindowStyle, $RedirectStandardOutput, $RedirectStandardError)
        if ($scenario -ne 'available' -or ($ArgumentList -join ' ') -ne 'serve --https=8444 http://127.0.0.1:13220') {
          throw 'Unexpected proxy process launch'
        }
        $script:proxyStarted = $true
        return [pscustomobject]@{ HasExited = $false }
      }
      try {
        $phone = Get-PhoneConfiguration -HttpsPort 8444 -BackendPort 13220
        if ($phone.login -ne 'author@example.invalid' -or $phone.username -ne 'Xenia' -or $phone.ContainsKey('addresses')) { throw 'Incorrect account binding' }
        $result = Start-PhoneAccess -PhoneConfiguration $phone -LogDirectory (Get-Location).Path
        $result.Url
      } catch {
        if ($script:proxyStarted) { throw }
        $_.Exception.Message
      }
    `;
    const result = spawnSync('powershell', ['-NoProfile', '-EncodedCommand', Buffer.from(invocation, 'utf16le').toString('base64')], {
      cwd: projectRoot,
      encoding: 'utf8',
    });
    expect(result.status, result.stderr).toBe(0);
    expect(result.stdout).toContain(expected);
  });
});
