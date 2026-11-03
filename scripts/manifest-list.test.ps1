$ErrorActionPreference = 'Stop'
. (Join-Path $PSScriptRoot 'common.ps1')
function Assert-That([bool]$Ok, [string]$Scenario) {
    if (-not $Ok) { throw "FAIL: $Scenario" }
    Write-Output "PASS: $Scenario"
}
$fixture = Join-Path ([IO.Path]::GetTempPath()) ('vibeghost-manifest-' + [guid]::NewGuid().ToString('N') + '.json')
$source = @'
{
  "npmGlobals": [
    "keep@1.0.0",
    "removed@2.0.0",
    "moved@3.0.0"
  ],
  "claudePlugins": {
    "enabled": [
      "a@x"
    ]
  },
  "codexPlugins": {
    "note": "hand formatted",
    "enabled": [
      "a@x",
      "b@x"
    ],
    "remote": []
  }
}
'@ -replace "`r", ''
try {
    [IO.File]::WriteAllText($fixture, $source)
    Set-ManifestList -ManifestPath $fixture -Path @('npmGlobals') -Values @('keep@1.0.0', 'moved@3.1.0') | Out-Null
    $after = [IO.File]::ReadAllText($fixture)
    $npm = ($after | ConvertFrom-Json).npmGlobals
    Assert-That (($npm -join ',') -eq 'keep@1.0.0,moved@3.1.0') 'a package gone from the machine leaves the list and a moved one is re-pinned'
    Assert-That ($after.Contains('"note": "hand formatted"') -and $after.Contains("  " + '"claudePlugins": {' + "`n    " + '"enabled": [')) 'lines outside the rewritten list keep their bytes'
    Set-ManifestList -ManifestPath $fixture -Path @('codexPlugins', 'enabled') -Values @('b@x') | Out-Null
    $parsed = [IO.File]::ReadAllText($fixture) | ConvertFrom-Json
    Assert-That ((@($parsed.codexPlugins.enabled) -join ',') -eq 'b@x' -and (@($parsed.claudePlugins.enabled) -join ',') -eq 'a@x') 'a nested path rewrites its own list, not a same-named list under another key'
    Set-ManifestList -ManifestPath $fixture -Path @('codexPlugins', 'remote') -Values @('r@openai-curated-remote') | Out-Null
    Assert-That ((@(([IO.File]::ReadAllText($fixture) | ConvertFrom-Json).codexPlugins.remote) -join ',') -eq 'r@openai-curated-remote') 'an empty list gains an entry'
    $before = [IO.File]::ReadAllBytes($fixture)
    Set-ManifestList -ManifestPath $fixture -Path @('codexPlugins', 'enabled') -Values @('b@x') | Out-Null
    $unchanged = [Convert]::ToBase64String($before) -eq [Convert]::ToBase64String([IO.File]::ReadAllBytes($fixture))
    Assert-That $unchanged 'a list that already matches the machine writes nothing'
} finally {
    if (Test-Path -LiteralPath $fixture) { Remove-Item -LiteralPath $fixture }
}
