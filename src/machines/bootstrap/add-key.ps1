# Needs $f (the authorized keys file) and $key (one public key line); sets $changed. Keeps every key already in the file.
$changed = $false
$have = if (Test-Path -LiteralPath $f) { @(Get-Content -LiteralPath $f) } else { @() }
if ($have -notcontains $key) {
  Set-Content -LiteralPath $f -Encoding ascii -Value (@($have | Where-Object { $_ }) + $key)
  $changed = $true
}
