# Hyper-V side of the validation lab. Runs elevated, reads one JSON request from -InFile and
# writes one JSON result to -OutFile; lab/backends/hyperv.mjs is its only caller. A Windows guest is
# built by applying the evaluation image straight into a VHDX with an unattend file, so no setup UI
# runs, and commands reach the guest over PowerShell Direct, which needs no guest network.
param([Parameter(Mandatory)][string]$InFile, [Parameter(Mandatory)][string]$OutFile)
$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'
$req = Get-Content -Raw -LiteralPath $InFile | ConvertFrom-Json
# The request can carry the guest password; it is read once and removed.
Remove-Item -LiteralPath $InFile -Force

function Write-Result($obj) {
  $tmp = "$OutFile.tmp"
  $obj | ConvertTo-Json -Depth 8 -Compress | Set-Content -LiteralPath $tmp -Encoding utf8
  Move-Item -LiteralPath $tmp -Destination $OutFile -Force
}
function Log($msg) {
  if ($req.log) { Add-Content -LiteralPath $req.log -Value ("{0} {1}" -f (Get-Date).ToUniversalTime().ToString('o'), $msg) }
}
function Iso($d) { $d.ToUniversalTime().ToString('o') }

function Get-GuestCredential {
  $sec = ConvertTo-SecureString $req.password -AsPlainText -Force
  New-Object System.Management.Automation.PSCredential ($req.user, $sec)
}

function Wait-GuestReady([int]$Seconds) {
  $cred = Get-GuestCredential
  $deadline = (Get-Date).AddSeconds($Seconds)
  $last = $null
  while ((Get-Date) -lt $deadline) {
    try {
      $r = Invoke-Command -VMName $req.name -Credential $cred -ErrorAction Stop -ScriptBlock { $env:COMPUTERNAME }
      if ($r) { return $true }
    } catch { $last = $_.Exception.Message }
    Start-Sleep -Seconds 5
  }
  Log "guest not ready: $last"
  return $false
}

function Get-GuestFacts {
  $cred = Get-GuestCredential
  Invoke-Command -VMName $req.name -Credential $cred -ErrorAction Stop -ScriptBlock {
    $cv = Get-ItemProperty 'HKLM:\SOFTWARE\Microsoft\Windows NT\CurrentVersion'
    $lic = Get-CimInstance SoftwareLicensingProduct -Filter "PartialProductKey IS NOT NULL AND ApplicationID='55c92734-d682-4d71-983e-d6ec3f16059f'" | Select-Object -First 1
    [ordered]@{
      computerName = $env:COMPUTERNAME
      edition = $cv.EditionID
      productName = $cv.ProductName
      build = "$($cv.CurrentBuild).$($cv.UBR)"
      displayVersion = $cv.DisplayVersion
      licenseName = $lic.Name
      licenseDescription = $lic.Description
      graceMinutes = $lic.GracePeriodRemaining
      licenseStatus = $lic.LicenseStatus
      guestNow = (Get-Date).ToUniversalTime().ToString('o')
    }
  }
}

function New-Unattend {
  $u = [Security.SecurityElement]::Escape($req.user)
  $p = [Security.SecurityElement]::Escape($req.password)
  $cn = [Security.SecurityElement]::Escape($req.computerName)
  $arch = 'processorArchitecture="amd64" publicKeyToken="31bf3856ad364e35" language="neutral" versionScope="nonSxS" xmlns:wcm="http://schemas.microsoft.com/WMIConfig/2002/State"'
  @"
<?xml version="1.0" encoding="utf-8"?>
<unattend xmlns="urn:schemas-microsoft-com:unattend">
  <settings pass="specialize">
    <component name="Microsoft-Windows-Shell-Setup" $arch>
      <ComputerName>$cn</ComputerName>
      <TimeZone>UTC</TimeZone>
    </component>
    <component name="Microsoft-Windows-Deployment" $arch>
      <RunSynchronous>
        <RunSynchronousCommand wcm:action="add">
          <Order>1</Order>
          <Path>reg add HKLM\SOFTWARE\Microsoft\Windows\CurrentVersion\Policies\System /v LocalAccountTokenFilterPolicy /t REG_DWORD /d 1 /f</Path>
        </RunSynchronousCommand>
      </RunSynchronous>
    </component>
  </settings>
  <settings pass="oobeSystem">
    <component name="Microsoft-Windows-International-Core" $arch>
      <InputLocale>en-US</InputLocale>
      <SystemLocale>en-US</SystemLocale>
      <UILanguage>en-US</UILanguage>
      <UserLocale>en-US</UserLocale>
    </component>
    <component name="Microsoft-Windows-Shell-Setup" $arch>
      <OOBE>
        <HideEULAPage>true</HideEULAPage>
        <HideOEMRegistrationScreen>true</HideOEMRegistrationScreen>
        <HideOnlineAccountScreens>true</HideOnlineAccountScreens>
        <HideWirelessSetupInOOBE>true</HideWirelessSetupInOOBE>
        <HideLocalAccountScreen>true</HideLocalAccountScreen>
        <ProtectYourPC>3</ProtectYourPC>
      </OOBE>
      <UserAccounts>
        <LocalAccounts>
          <LocalAccount wcm:action="add">
            <Name>$u</Name>
            <Group>Administrators</Group>
            <Password><Value>$p</Value><PlainText>true</PlainText></Password>
          </LocalAccount>
        </LocalAccounts>
      </UserAccounts>
    </component>
  </settings>
</unattend>
"@
}

function Invoke-Provision {
  if (Get-VM -Name $req.name -ErrorAction SilentlyContinue) { throw "a VM named $($req.name) already exists" }
  New-Item -ItemType Directory -Force -Path $req.vmDir | Out-Null
  $vhd = Join-Path $req.vmDir "$($req.name).vhdx"
  if (Test-Path -LiteralPath $vhd) { throw "$vhd already exists" }
  Log "mount iso $($req.iso)"
  $img = Mount-DiskImage -ImagePath $req.iso -PassThru
  $vhdMounted = $false
  try {
    $letter = ($img | Get-Volume).DriveLetter
    $wim = "${letter}:\sources\install.wim"
    if (-not (Test-Path $wim)) { $wim = "${letter}:\sources\install.esd" }
    $info = & dism.exe /English /Get-WimInfo "/WimFile:$wim"
    if ($LASTEXITCODE) { throw "dism Get-WimInfo exited $LASTEXITCODE" }
    $indexes = @(); $cur = $null
    foreach ($line in $info) {
      if ($line -match '^Index : (\d+)') { $cur = [int]$Matches[1] }
      if ($line -match '^Name : (.+)$' -and $cur) { $indexes += [pscustomobject]@{ index = $cur; name = $Matches[1].Trim() } }
    }
    $pick = $indexes | Where-Object { $_.name -match $req.imageMatch } | Select-Object -First 1
    if (-not $pick) { throw "no image matching '$($req.imageMatch)' in $wim; found: $(($indexes | ForEach-Object name) -join ', ')" }
    Log "image $($pick.index) $($pick.name)"
    New-VHD -Path $vhd -SizeBytes ([int64]$req.sizeGB * 1GB) -Dynamic | Out-Null
    $disk = Mount-VHD -Path $vhd -Passthru | Get-Disk
    $vhdMounted = $true
    Initialize-Disk -Number $disk.Number -PartitionStyle GPT
    Get-Partition -DiskNumber $disk.Number -ErrorAction SilentlyContinue | Remove-Partition -Confirm:$false -ErrorAction SilentlyContinue
    # Windows assigns no drive letter to a partition already typed as the EFI system partition, so
    # it is created as basic data, given its boot files, and retyped afterwards.
    $efi = New-Partition -DiskNumber $disk.Number -Size 260MB -GptType '{ebd0a0a2-b9e5-4433-87c0-68b6b72699c7}' -AssignDriveLetter
    $efi | Format-Volume -FileSystem FAT32 -NewFileSystemLabel System -Confirm:$false | Out-Null
    New-Partition -DiskNumber $disk.Number -Size 16MB -GptType '{e3c9e316-0b5c-4db8-817d-f92df00215ae}' | Out-Null
    $os = New-Partition -DiskNumber $disk.Number -UseMaximumSize -AssignDriveLetter
    $os | Format-Volume -FileSystem NTFS -NewFileSystemLabel Windows -Confirm:$false | Out-Null
    $efiLetter = (Get-Partition -DiskNumber $disk.Number -PartitionNumber $efi.PartitionNumber).DriveLetter
    $osLetter = (Get-Partition -DiskNumber $disk.Number -PartitionNumber $os.PartitionNumber).DriveLetter
    if (-not $efiLetter -or -not $osLetter) { throw "partitions got no drive letter (system '$efiLetter', windows '$osLetter')" }
    Log "apply image to ${osLetter}:"
    & dism.exe /English /Apply-Image "/ImageFile:$wim" "/Index:$($pick.index)" "/ApplyDir:${osLetter}:\" | Out-Null
    if ($LASTEXITCODE) { throw "dism Apply-Image exited $LASTEXITCODE" }
    Log "bcdboot"
    # The host's bcdboot: measured 2026-11-03, the 26300 image's own bcdboot exited 0xC0E90002 on a
    # 26200 host without a message, while the host's wrote the same image's boot files.
    & "$env:windir\System32\bcdboot.exe" "${osLetter}:\Windows" /s "${efiLetter}:" /f UEFI | Out-Null
    if ($LASTEXITCODE) { throw "bcdboot exited $LASTEXITCODE" }
    Remove-PartitionAccessPath -DiskNumber $disk.Number -PartitionNumber $efi.PartitionNumber -AccessPath "${efiLetter}:\"
    Set-Partition -DiskNumber $disk.Number -PartitionNumber $efi.PartitionNumber -GptType '{c12a7328-f81f-11d2-ba4b-00a0c93ec93b}'
    New-Item -ItemType Directory -Force -Path "${osLetter}:\Windows\Panther" | Out-Null
    New-Unattend | Set-Content -LiteralPath "${osLetter}:\Windows\Panther\unattend.xml" -Encoding utf8
  } finally {
    if ($vhdMounted) { Dismount-VHD -Path $vhd }
    Dismount-DiskImage -ImagePath $req.iso | Out-Null
  }
  Log "create vm"
  $vm = New-VM -Name $req.name -Generation 2 -MemoryStartupBytes ([int64]$req.memoryMB * 1MB) -VHDPath $vhd -SwitchName $req.switch -Path $req.vmDir
  Set-VM -VM $vm -ProcessorCount $req.cpus -StaticMemory -CheckpointType Standard -AutomaticCheckpointsEnabled $false -AutomaticStopAction TurnOff -Notes 'agenv validation lab guest'
  Set-VMKeyProtector -VM $vm -NewLocalKeyProtector
  Enable-VMTPM -VM $vm
  Start-VM -VM $vm
  Log "first boot; waiting for PowerShell Direct"
  if (-not (Wait-GuestReady -Seconds ([int]$req.readySeconds))) { throw 'guest never answered over PowerShell Direct' }
  Start-Sleep -Seconds 60
  Invoke-DesktopSession | Out-Null
  $facts = Get-GuestFacts
  Log "guest ready build $($facts.build)"
  $snap = Invoke-Snapshot
  @{ vmId = "$($vm.Id)"; vhd = $vhd; image = $pick; guest = $facts; snapshot = $snap; provisionedAt = Iso (Get-Date) }
}

# A guest signs its account in at boot, so user-session behaviour (a Task Scheduler launch in the
# interactive session, a desktop shortcut) has a real desktop to run in, as on a person's machine.
function Invoke-DesktopSession {
  $cred = Get-GuestCredential
  Invoke-Command -VMName $req.name -Credential $cred -ErrorAction Stop -ArgumentList $req.user, $req.password -ScriptBlock {
    param($u, $p)
    $k = 'HKLM:\SOFTWARE\Microsoft\Windows NT\CurrentVersion\Winlogon'
    Set-ItemProperty -Path $k -Name AutoAdminLogon -Value '1'
    Set-ItemProperty -Path $k -Name DefaultUserName -Value $u
    Set-ItemProperty -Path $k -Name DefaultPassword -Value $p
    Set-ItemProperty -Path $k -Name DefaultDomainName -Value $env:COMPUTERNAME
    # Windows 11 hides password sign-in behind Windows Hello by default, which blocks automatic sign-in.
    $pl = 'HKLM:\SOFTWARE\Microsoft\Windows NT\CurrentVersion\PasswordLess\Device'
    New-Item -Path $pl -Force | Out-Null
    Set-ItemProperty -Path $pl -Name DevicePasswordLessBuildVersion -Value 0 -Type DWord
  }
  # A graceful restart: Restart-VM resets the machine before the registry is flushed to disk.
  try { Invoke-Command -VMName $req.name -Credential $cred -ScriptBlock { & "$env:windir\System32\shutdown.exe" /r /t 0 /f } } catch {}
  Start-Sleep -Seconds 20
  if (-not (Wait-GuestReady -Seconds 600)) { throw 'guest did not come back after enabling its desktop session' }
  $deadline = (Get-Date).AddSeconds(300)
  while ((Get-Date) -lt $deadline) {
    $n = Invoke-Command -VMName $req.name -Credential $cred -ScriptBlock { @(Get-Process explorer -ErrorAction SilentlyContinue).Count }
    if ($n -gt 0) { Start-Sleep -Seconds 30; return @{ desktop = $true } }
    Start-Sleep -Seconds 5
  }
  throw 'no desktop session appeared after sign-in'
}

function Invoke-Snapshot {
  $name = if ($req.snapshotName) { $req.snapshotName } else { 'base' }
  Get-VMSnapshot -VMName $req.name -Name $name -ErrorAction SilentlyContinue | Remove-VMSnapshot -Confirm:$false
  Checkpoint-VM -Name $req.name -SnapshotName $name
  $s = Get-VMSnapshot -VMName $req.name -Name $name
  @{ snapshotId = "$($s.Id)"; snapshotName = $s.Name; createdAt = Iso $s.CreationTime; state = "$($s.State)" }
}

function Invoke-Restore {
  $name = if ($req.snapshotName) { $req.snapshotName } else { 'base' }
  $s = Get-VMSnapshot -VMName $req.name -Name $name
  $began = Get-Date
  Restore-VMSnapshot -VMSnapshot $s -Confirm:$false
  $restored = Get-Date
  if ((Get-VM -Name $req.name).State -ne 'Running') { Start-VM -Name $req.name }
  # A Linux guest has no PowerShell Direct; its caller waits for SSH instead.
  $ready = if ($req.os -eq 'linux') { $null } else { Wait-GuestReady -Seconds ([int]$req.readySeconds) }
  @{ snapshotId = "$($s.Id)"; snapshotName = $s.Name; restoreStartedAt = Iso $began; restoredAt = Iso $restored; readyAt = Iso (Get-Date); ready = $ready; state = "$((Get-VM -Name $req.name).State)" }
}

# A Linux guest boots the Ubuntu cloud image converted to VHDX, with a small FAT32 disk labelled
# CIDATA carrying cloud-init's NoCloud user-data and meta-data, so no installer runs.
function Invoke-ProvisionLinux {
  if (Get-VM -Name $req.name -ErrorAction SilentlyContinue) { throw "a VM named $($req.name) already exists" }
  New-Item -ItemType Directory -Force -Path $req.vmDir | Out-Null
  $vhd = Join-Path $req.vmDir "$($req.name).vhdx"
  $seed = Join-Path $req.vmDir "$($req.name)-seed.vhdx"
  Move-Item -LiteralPath $req.convertedVhd -Destination $vhd
  Resize-VHD -Path $vhd -SizeBytes ([int64]$req.sizeGB * 1GB)
  New-VHD -Path $seed -SizeBytes 64MB -Dynamic | Out-Null
  $disk = Mount-VHD -Path $seed -Passthru | Get-Disk
  try {
    Initialize-Disk -Number $disk.Number -PartitionStyle MBR
    $part = New-Partition -DiskNumber $disk.Number -UseMaximumSize -AssignDriveLetter
    $part | Format-Volume -FileSystem FAT32 -NewFileSystemLabel CIDATA -Confirm:$false | Out-Null
    $l = (Get-Partition -DiskNumber $disk.Number -PartitionNumber $part.PartitionNumber).DriveLetter
    if (-not $l) { throw 'seed disk got no drive letter' }
    [IO.File]::WriteAllText("$($l):\user-data", $req.userData)
    [IO.File]::WriteAllText("$($l):\meta-data", $req.metaData)
  } finally { Dismount-VHD -Path $seed }
  Log "create vm"
  $vm = New-VM -Name $req.name -Generation 2 -MemoryStartupBytes ([int64]$req.memoryMB * 1MB) -VHDPath $vhd -SwitchName $req.switch -Path $req.vmDir
  Add-VMHardDiskDrive -VM $vm -Path $seed
  Set-VMFirmware -VM $vm -SecureBootTemplate MicrosoftUEFICertificateAuthority
  Set-VM -VM $vm -ProcessorCount $req.cpus -StaticMemory -CheckpointType Standard -AutomaticCheckpointsEnabled $false -AutomaticStopAction TurnOff -Notes 'agenv validation lab guest'
  Start-VM -VM $vm
  $mac = (Get-VMNetworkAdapter -VM $vm).MacAddress
  @{ vmId = "$($vm.Id)"; vhd = $vhd; seed = $seed; mac = $mac; startedAt = Iso (Get-Date) }
}

function Invoke-Ip {
  $a = Get-VMNetworkAdapter -VMName $req.name
  $mac = ($a.MacAddress -replace '(..)(?!$)', '$1-').ToUpper()
  $kvp = @($a.IPAddresses | Where-Object { $_ -match '^\d+\.\d+\.\d+\.\d+$' })
  $arp = @(Get-NetNeighbor -LinkLayerAddress $mac -AddressFamily IPv4 -ErrorAction SilentlyContinue | Where-Object State -ne 'Unreachable' | ForEach-Object IPAddress)
  @{ mac = $mac; kvp = $kvp; arp = $arp }
}

function Invoke-Run {
  $cred = Get-GuestCredential
  $started = Get-Date
  $r = Invoke-Command -VMName $req.name -Credential $cred -ErrorAction Stop -ArgumentList $req.exe, @($req.args) -ScriptBlock {
    param($exe, $argv)
    $out = New-Object System.Collections.Generic.List[string]
    $err = New-Object System.Collections.Generic.List[string]
    $global:LASTEXITCODE = $null
    & $exe @argv 2>&1 | ForEach-Object { if ($_ -is [System.Management.Automation.ErrorRecord]) { $err.Add("$_") } else { $out.Add("$_") } }
    $code = $LASTEXITCODE
    if ($null -eq $code) { $code = if ($?) { 0 } else { 1 } }
    $cv = Get-ItemProperty 'HKLM:\SOFTWARE\Microsoft\Windows NT\CurrentVersion'
    $nl = [Environment]::NewLine
    [ordered]@{ exit = $code; stdout = ($out -join $nl); stderr = ($err -join $nl); build = "$($cv.CurrentBuild).$($cv.UBR)"; computerName = $env:COMPUTERNAME }
  }
  @{ runStartedAt = Iso $started; runEndedAt = Iso (Get-Date); exit = $r.exit; stdout = $r.stdout; stderr = $r.stderr; build = $r.build; computerName = $r.computerName }
}

function Invoke-Collect {
  $cred = Get-GuestCredential
  $s = New-PSSession -VMName $req.name -Credential $cred
  try {
    New-Item -ItemType Directory -Force -Path $req.dest | Out-Null
    Copy-Item -FromSession $s -Path $req.guestPath -Destination $req.dest -Recurse -Force
  } finally { Remove-PSSession $s }
  @{ collected = @(Get-ChildItem -LiteralPath $req.dest -Recurse -File | ForEach-Object { @{ path = $_.FullName; bytes = $_.Length; sha256 = (Get-FileHash -LiteralPath $_.FullName -Algorithm SHA256).Hash.ToLower() } }) }
}

function Invoke-Push {
  $cred = Get-GuestCredential
  $s = New-PSSession -VMName $req.name -Credential $cred
  try {
    Invoke-Command -Session $s -ArgumentList (Split-Path -Parent $req.dest) -ScriptBlock { param($d) New-Item -ItemType Directory -Force -Path $d | Out-Null }
    Copy-Item -ToSession $s -Path $req.src -Destination $req.dest -Recurse -Force
    $h = Invoke-Command -Session $s -ArgumentList $req.dest -ScriptBlock { param($p) if (Test-Path -LiteralPath $p -PathType Leaf) { (Get-FileHash -LiteralPath $p -Algorithm SHA256).Hash.ToLower() } else { $null } }
  } finally { Remove-PSSession $s }
  @{ dest = $req.dest; sha256 = $h }
}

function Invoke-Discard {
  $vm = Get-VM -Name $req.name -ErrorAction SilentlyContinue
  if (-not $vm) { return @{ discarded = $false; reason = 'absent' } }
  if ($vm.Notes -ne 'agenv validation lab guest') { throw "$($req.name) is not a lab guest; refusing to discard it" }
  $disks = @(Get-VMHardDiskDrive -VM $vm | ForEach-Object Path)
  if ($vm.State -ne 'Off') { Stop-VM -VM $vm -TurnOff -Force }
  Get-VMSnapshot -VM $vm | Remove-VMSnapshot -Confirm:$false
  Remove-VM -VM $vm -Force
  foreach ($d in $disks) { if ($d -and (Test-Path -LiteralPath $d)) { Remove-Item -LiteralPath $d -Force } }
  @{ discarded = $true; disks = $disks; gone = -not (Get-VM -Name $req.name -ErrorAction SilentlyContinue) }
}

function Invoke-Scratch {
  # A diskless VM, created only so discard can be exercised on something no run depends on.
  $vm = New-VM -Name $req.name -Generation 2 -MemoryStartupBytes 512MB -NoVHD -Path $req.vmDir
  Set-VM -VM $vm -Notes 'agenv validation lab guest'
  @{ vmId = "$($vm.Id)"; state = "$($vm.State)" }
}

function Invoke-State {
  $vm = Get-VM -Name $req.name -ErrorAction SilentlyContinue
  if (-not $vm) { return @{ exists = $false } }
  @{ exists = $true; vmId = "$($vm.Id)"; state = "$($vm.State)"; notes = $vm.Notes; snapshots = @(Get-VMSnapshot -VM $vm | ForEach-Object { @{ id = "$($_.Id)"; name = $_.Name; createdAt = Iso $_.CreationTime } }) }
}

# The guest's display as Hyper-V renders it (Msvm_VirtualSystemManagementService
# GetVirtualSystemThumbnailImage, RGB565), saved as a JPEG no larger than the requested size.
function Invoke-Capture {
  $ns = 'root\virtualization\v2'
  $vm = Get-CimInstance -Namespace $ns -ClassName Msvm_ComputerSystem -Filter "ElementName='$($req.name)'"
  if (-not $vm) { throw "no VM named $($req.name)" }
  $vssd = Get-CimAssociatedInstance -InputObject $vm -ResultClassName Msvm_VirtualSystemSettingData | Where-Object { $_.VirtualSystemType -eq 'Microsoft:Hyper-V:System:Realized' }
  $svc = Get-CimInstance -Namespace $ns -ClassName Msvm_VirtualSystemManagementService
  $w = [int]$req.width; $h = [int]$req.height
  $r = Invoke-CimMethod -InputObject $svc -MethodName GetVirtualSystemThumbnailImage -Arguments @{ TargetSystem = $vssd; WidthPixels = [uint16]$w; HeightPixels = [uint16]$h }
  if ($r.ReturnValue -ne 0 -or -not $r.ImageData) { throw "thumbnail returned $($r.ReturnValue)" }
  Add-Type -AssemblyName System.Drawing
  $bmp = New-Object System.Drawing.Bitmap $w, $h, ([System.Drawing.Imaging.PixelFormat]::Format16bppRgb565)
  $lock = $bmp.LockBits((New-Object System.Drawing.Rectangle 0, 0, $w, $h), [System.Drawing.Imaging.ImageLockMode]::WriteOnly, $bmp.PixelFormat)
  for ($y = 0; $y -lt $h; $y++) { [System.Runtime.InteropServices.Marshal]::Copy([byte[]]$r.ImageData, $y * $w * 2, [IntPtr]($lock.Scan0.ToInt64() + $y * $lock.Stride), $w * 2) }
  $bmp.UnlockBits($lock)
  New-Item -ItemType Directory -Force -Path (Split-Path -Parent $req.dest) | Out-Null
  $bmp.Save($req.dest, [System.Drawing.Imaging.ImageFormat]::Jpeg)
  $bmp.Dispose()
  @{ dest = $req.dest; width = $w; height = $h; bytes = (Get-Item -LiteralPath $req.dest).Length }
}


try {
  $result = switch ($req.op) {
    'provision' { Invoke-Provision }
    'snapshot' { Invoke-Snapshot }
    'restore' { Invoke-Restore }
    'run' { Invoke-Run }
    'collect' { Invoke-Collect }
    'push' { Invoke-Push }
    'discard' { Invoke-Discard }
    'scratch' { Invoke-Scratch }
    'state' { Invoke-State }
    'facts' { Get-GuestFacts }
    'desktop' { Invoke-DesktopSession }
    'provision-linux' { Invoke-ProvisionLinux }
    'ip' { Invoke-Ip }
    'capture' { Invoke-Capture }
    default { throw "unknown op $($req.op)" }
  }
  Write-Result @{ ok = $true; op = $req.op; result = $result }
} catch {
  Log "error: $($_.Exception.Message)"
  Write-Result @{ ok = $false; op = $req.op; error = $_.Exception.Message; at = "$($_.InvocationInfo.ScriptLineNumber)" }
  exit 1
}
