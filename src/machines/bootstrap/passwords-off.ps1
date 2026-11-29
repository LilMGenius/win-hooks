# Needs $cfg (the sshd_config path); sets $changed. Puts one PasswordAuthentication no before the first Match block, since a setting
# after it applies to that block only, removes the commented default and any other top-level line for it, and writes nothing when
# the file already reads that way.
$crlf = [string][char]13 + [string][char]10
$old = [IO.File]::ReadAllText($cfg)
$head = New-Object System.Collections.Generic.List[string]
$tail = New-Object System.Collections.Generic.List[string]
$inMatch = $false
foreach ($l in ($old -split '\r?\n')) {
  if ($l -match '^\s*Match\b') { $inMatch = $true }
  if ($inMatch) { $tail.Add($l) } elseif ($l -notmatch '^\s*#?\s*PasswordAuthentication\b') { $head.Add($l) }
}
while ($head.Count -gt 0 -and $head[$head.Count - 1] -eq '') { $head.RemoveAt($head.Count - 1) }
$lines = @($head) + 'PasswordAuthentication no'
if ($tail.Count -gt 0) { $lines += ''; $lines += @($tail) }
$new = $lines -join $crlf
if (-not $new.EndsWith($crlf)) { $new += $crlf }
$changed = $new -cne $old
if ($changed) { [IO.File]::WriteAllText($cfg, $new, (New-Object Text.ASCIIEncoding)) }
