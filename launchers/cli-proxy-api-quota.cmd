@echo off
title cli-proxy-api-quota
rem Prints a table of each Claude account CPA holds: weekly limits left, which one blocks, when it
rem resets, the reset tickets left and an account hold. Read-only: it asks Anthropic's usage endpoint
rem and token count with each auth file's token and never prints a token. The PowerShell after the
rem marker line below runs from this file's own bytes, so a Desktop hardlink needs no second file.
set "PS=powershell"
where pwsh >nul 2>&1 && set "PS=pwsh"
%PS% -NoProfile -ExecutionPolicy Bypass -Command "$s = [IO.File]::ReadAllText('%~f0'); Invoke-Expression $s.Substring($s.LastIndexOf('#' + 'PS') + 3)"
set "status=%errorlevel%"
echo.
pause
exit /b %status%
#PS
$cpaHome = [Environment]::GetEnvironmentVariable('CLI_PROXY_API_HOME', 'User')
if (-not $cpaHome) { $cpaHome = $env:CLI_PROXY_API_HOME }
if (-not $cpaHome) { Write-Host 'CLI_PROXY_API_HOME is not set. Run the bootstrap first.'; exit 1 }
$authDir = '~/.cli-proxy-api'
$line = Select-String -LiteralPath (Join-Path $cpaHome 'config.yaml') -Pattern '^auth-dir:\s*"?([^"]+?)"?\s*$' -ErrorAction SilentlyContinue | Select-Object -First 1
if ($line) { $authDir = $line.Matches[0].Groups[1].Value }
if ($authDir.StartsWith('~')) { $authDir = Join-Path $HOME $authDir.Substring(1).TrimStart('/', '\') }
$files = @(Get-ChildItem -LiteralPath $authDir -Filter '*.json' -File -ErrorAction SilentlyContinue)
if (-not $files.Count) { Write-Host ('No auth files in ' + $authDir); exit 1 }

# The same request CPA's management panel sends for its Claude quota page.
$url = 'https://api.anthropic.com/api/oauth/usage?cedar_ember=1&skip_spend=1'
$local = { param($t) if ($t) { ([DateTimeOffset]::Parse($t)).ToLocalTime().ToString('MM-dd HH:mm') } else { '' } }
# The error code an Anthropic error answer names in error.details.error_code (organization_on_hold for an account hold), or nothing.
# PowerShell 7 keeps the answer in ErrorDetails; Windows PowerShell 5.1 leaves it empty, so there no code is named.
$errorCode = { param($failure) if ($failure.ErrorDetails.Message) { try { ($failure.ErrorDetails.Message | ConvertFrom-Json -ErrorAction Stop).error.details.error_code } catch { $null } } }
$tokenCount = '{"model":"claude-haiku-4-5","messages":[{"role":"user","content":"hi"}]}'
$rows = foreach ($f in $files) {
    $a = Get-Content -Raw -LiteralPath $f.FullName | ConvertFrom-Json
    if ($a.type -ne 'claude') { continue }
    $row = [ordered]@{ Account = $a.email; CPA = $(if ($a.disabled) { 'off' } else { 'on' }); 'Weekly left' = ''; 'Model left' = ''; Blocked = ''; Resets = ''; Tickets = ''; 'Usable ticket' = '' }
    $headers = @{ Authorization = 'Bearer ' + $a.access_token; 'anthropic-beta' = 'oauth-2025-04-20'; 'User-Agent' = 'claude-cli/2.1.280 (external, cli)' }
    try {
        $j = Invoke-RestMethod -Uri $url -TimeoutSec 20 -Headers $headers
        $limits = @($j.limits)
        $all = $limits | Where-Object kind -eq 'weekly_all' | Select-Object -First 1
        if ($all) {
            $row['Weekly left'] = [string](100 - $all.percent) + '%'
            $row.Resets = if ($agenvQuotaGuard -and $all.resets_at) { ([DateTimeOffset]$all.resets_at).ToUniversalTime().ToString('o') } else { & $local $all.resets_at }
        }
        $row['Model left'] = (@($limits | Where-Object { $_.scope.model.display_name } | ForEach-Object { $_.scope.model.display_name + ' ' + (100 - $_.percent) + '%' }) -join ', ')
        if ($j.five_hour) { $row['Model left'] = ('5h ' + (100 - [int]$j.five_hour.utilization) + '%, ' + $row['Model left']).TrimEnd(', ') }
        $row.Blocked = (@($limits | Where-Object is_active | Where-Object { $_.percent -ge 100 } | ForEach-Object { if ($_.scope.model.display_name) { $_.scope.model.display_name } else { 'all' } }) -join ', ')
        $grants = @($j.cedar_ember.grants)
        if ($grants.Count) {
            $row.Tickets = [string](($grants | Measure-Object resets_left -Sum).Sum) + '/' + (($grants | Measure-Object resets_total -Sum).Sum)
            $row['Usable ticket'] = (@($grants | Where-Object { $_.resets_left -gt 0 } | ForEach-Object { $_.type + ' until ' + (& $local $_.ends_at) }) -join ', ')
        }
    } catch {
        $code = $_.Exception.Response.StatusCode.value__
        $named = & $errorCode $_
        $row['Weekly left'] = $(if ($code) { 'HTTP ' + $code } else { 'error' })
        $row.Blocked = $(if ($named) { $named } elseif ($code -eq 401) { 'login expired' } elseif ($code -eq 403) { 'no permission' } else { $_.Exception.Message.Substring(0, [Math]::Min(60, $_.Exception.Message.Length)) })
    }
    # An account hold is an answer of the model API (error code organization_on_hold), which the usage endpoint above need not show.
    # Counting the tokens of one word generates nothing and spends no share; the error code a refusal names goes first in Blocked.
    try {
        $null = Invoke-RestMethod -Method Post -Uri 'https://api.anthropic.com/v1/messages/count_tokens' -TimeoutSec 20 -Headers ($headers + @{ 'anthropic-version' = '2023-06-01' }) -ContentType 'application/json' -Body $tokenCount
    } catch {
        $named = & $errorCode $_
        if ($named -and $row.Blocked -notlike ('*' + $named + '*')) { $row.Blocked = (@($named, $row.Blocked) | Where-Object { $_ }) -join ', ' }
    }
    [pscustomobject]$row
}
# Machine rows must not wrap an account's reset onto a second line.
if ($agenvQuotaGuard) { $rows | ForEach-Object { ($_.PSObject.Properties.Value -join ' ') }; exit 0 }
$rows | Format-Table -AutoSize -Wrap | Out-String -Width 220 | Write-Host
Write-Host ('Read ' + (Get-Date -Format 'yyyy-MM-dd HH:mm') + '. Left = 100% minus used; times are local.')
exit 0
