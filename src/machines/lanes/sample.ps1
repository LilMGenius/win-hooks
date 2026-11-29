# Samples this computer's memory and processor every 2 seconds for the lane measurement, one marked JSON line per sample. CIM classes
# are used because Korean Windows does not localize them the way it does performance counter names.
$ErrorActionPreference = 'Stop'
$end = (Get-Date).AddSeconds(__SECONDS__)
while ((Get-Date) -lt $end) {
  $os = Get-CimInstance Win32_OperatingSystem
  $cpu = (Get-CimInstance Win32_PerfFormattedData_PerfOS_Processor -Filter "Name='_Total'").PercentProcessorTime
  '@@agenv-sample ' + ([ordered]@{ at = (Get-Date).ToUniversalTime().ToString('o'); availMB = [int]($os.FreePhysicalMemory / 1KB); commitMB = [int](($os.TotalVirtualMemorySize - $os.FreeVirtualMemory) / 1KB); cpu = [int]$cpu } | ConvertTo-Json -Compress)
  Start-Sleep -Seconds 2
}
