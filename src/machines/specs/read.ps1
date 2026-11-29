# Reads what this computer says about itself with CIM classes (which Korean Windows does not localize the way it does performance counter
# names) and prints one line starting with the marker. It reads no serial number and no user name, so nothing in the answer
# identifies a person; the answer is a description a person can compare machines by.
$ErrorActionPreference = 'Stop'
try { [Console]::OutputEncoding = New-Object System.Text.UTF8Encoding($false) } catch { }
$cs = Get-CimInstance Win32_ComputerSystem
$os = Get-CimInstance Win32_OperatingSystem
$cpu = Get-CimInstance Win32_Processor | Select-Object -First 1
$bios = Get-CimInstance Win32_BIOS
$video = @(Get-CimInstance Win32_VideoController)
$screen = $video | Where-Object { $_.CurrentHorizontalResolution } | Select-Object -First 1
$specs = [ordered]@{
  maker = $cs.Manufacturer
  model = $cs.Model
  family = $cs.SystemFamily
  ramGB = [math]::Round($cs.TotalPhysicalMemory / 1GB, 1)
  cpu = [ordered]@{ name = ([string]$cpu.Name).Trim(); cores = $cpu.NumberOfCores; threads = $cpu.NumberOfLogicalProcessors }
  os = [ordered]@{ caption = $os.Caption; version = $os.Version }
  osInstalled = $os.InstallDate.ToString('yyyy-MM-dd')
  bios = [ordered]@{ version = $bios.SMBIOSBIOSVersion; date = $bios.ReleaseDate.ToString('yyyy-MM-dd') }
  gpus = @($video | ForEach-Object { [ordered]@{ name = $_.Name; driver = $_.DriverVersion } })
  disks = @(Get-CimInstance Win32_DiskDrive | ForEach-Object { [ordered]@{ model = ([string]$_.Model).Trim(); gb = [math]::Round($_.Size / 1GB, 0) } })
  volumes = @(Get-CimInstance Win32_LogicalDisk -Filter 'DriveType=3' | ForEach-Object { [ordered]@{ drive = $_.DeviceID; freeGB = [math]::Round($_.FreeSpace / 1GB, 0); totalGB = [math]::Round($_.Size / 1GB, 0) } })
  memoryModules = @(Get-CimInstance Win32_PhysicalMemory | ForEach-Object { [ordered]@{ gb = [math]::Round($_.Capacity / 1GB, 0); mhz = $_.ConfiguredClockSpeed; maker = ([string]$_.Manufacturer).Trim() } })
  display = $(if ($screen) { '' + $screen.CurrentHorizontalResolution + 'x' + $screen.CurrentVerticalResolution + '@' + $screen.CurrentRefreshRate } else { '' })
  adapters = @(Get-NetAdapter -Physical -ErrorAction SilentlyContinue | Where-Object Status -eq 'Up' | ForEach-Object { [ordered]@{ name = $_.InterfaceDescription; speed = $_.LinkSpeed } })
  winget = [bool](Get-Command winget -ErrorAction SilentlyContinue)
}
'@@agenv-specs ' + ($specs | ConvertTo-Json -Compress -Depth 5)
