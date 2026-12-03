# Runtime boundary preflight

Owner of the preflight that [`CONTRACT.md`](./CONTRACT.md#runtime-boundary-preflight) points to.

Use this order before downloading review tools, copying credentials, preparing a workspace, or dispatching an expensive review:

1. Identify the actual executable, OS, shell, working directory, runtime home, permission profile and configured provider route. A Windows executable invoked from WSL still runs on Windows; it does not prove Linux connectivity. Compare the active route with the manifest before selecting the endpoint to probe. Keep config bodies and credentials out of evidence.
2. Probe the same endpoint from the host and from the runtime that will make model requests. Record command exit and HTTP status separately. Refusal or timeout is a transport failure; an HTTP authentication rejection proves reachability but not usable credentials. A models-list response does not prove inference works.
3. Exercise the required file-access primitive inside the exact normal reviewer sandbox with a disposable fixture. For a descriptor-based intake contract, verify the no-follow directory chain and same-descriptor read; an ordinary file read is not a substitute. Check that a forbidden write is denied. Host permission to start WSL does not prove that a sandboxed Windows child may start it. Use a native Linux CLI when that is the supported runtime, then repeat these checks there.
4. Once transport and file access pass, prepare only the required isolated runtime and credentials under its normal policy. Make one minimal inference request with the selected model before launching the review wave. Keep HTTP reachability, inference, full artifact retrieval and the reviewer verdict as separate gates. Do not count a process exiting successfully while reporting INCONCLUSIVE as approval.

When a gate fails, preserve the failing command, runtime identity and result locally. Retry only after a relevant input changes or with a materially different supported path. Rebuilding temporary infrastructure against the same failed prerequisite is not progress. Prefer platform-supported configuration before downloading a relay; do not disable Defender, firewall or sandbox controls to manufacture a pass.

## Windows-hosted provider from WSL

For Windows 11 22H2 or later, [Microsoft's mirrored networking](https://learn.microsoft.com/en-us/windows/wsl/networking#mirrored-mode-networking) supports Linux-to-Windows IPv4 loopback access. Check the installed OS/WSL versions and existing configuration first. With the user's authorization, merge this setting into the existing `[wsl2]` section of `%USERPROFILE%\.wslconfig`; preserve unrelated settings and avoid a second section:

```ini
[wsl2]
networkingMode=mirrored
```

This is a host-wide WSL setting, not a per-project file. It is not currently captured or applied by the manifest/bootstrap. Preserve the previous value or absence before changing it. Save running WSL and Docker work before `wsl --shutdown`, which stops all WSL distributions; the new configuration applies when WSL starts again. To reverse the change, restore the previous value or remove only the added setting and restart WSL. See Microsoft's [configuration scope and restart rules](https://learn.microsoft.com/en-us/windows/wsl/wsl-config).

From the repository root in PowerShell 7, select an installed WSL distribution and probe the manifest's OCX endpoint with the Linux `curl` executable:

```powershell
$reviewManifest = Get-Content -LiteralPath ./manifest.json -Raw | ConvertFrom-Json
$reviewDistro = 'Ubuntu' # Use the installed distribution selected for the review.
$reviewUri = "http://127.0.0.1:$($reviewManifest.opencodex.port)/v1/models"
$reviewStatus = & wsl.exe -d $reviewDistro --exec /usr/bin/curl --noproxy '*' -sS --max-time 10 -o /dev/null -w '%{http_code}' $reviewUri
$reviewExit = $LASTEXITCODE
if ($reviewExit -ne 0 -or ($reviewStatus -join '').Trim() -ne '200') {
    throw "WSL endpoint preflight failed: curl exit=$reviewExit; require exactly HTTP 200."
}
```

The probe uses `--exec` to bypass the distribution shell, preserving the literal `*` argument, emits no response body and avoids an escaped newline crossing multiple shells. Success clears this endpoint gate only. If it fails, inspect the specific listener, route and applicable firewall rule; do not expose the provider on all LAN interfaces as a default workaround.

When mirrored mode cannot start, WSL falls back to `networkingMode=None` and the distribution has loopback only: no `eth0` address, no DNS, and every download fails with `EAI_AGAIN`. The only true line is on stderr at VM start (`CreateInstance/CreateVm/ConfigureNetworking/0x8007054f`, shown with `$env:WSL_UTF8=1; wsl --shutdown; wsl -d <distro> -e true`), and no Windows event log records it. The failing call is the host's reservation of 4095 contiguous ports for the guest ([microsoft/WSL#41812](https://github.com/microsoft/WSL/issues/41812)): it tries fixed windows on a 1365-port step and refuses every window that holds a listening port, an excluded range or a port in use, so one desktop app listening in the last free window is enough. Read the cause with the reservation itself, `HcnReserveGuestNetworkServicePortRange` from `computenetwork.dll` with 4095 ports through the P/Invoke the issue gives, run elevated, which answers `0x8007054F` while 3071 succeeds, then list each window's holders with `Get-NetTCPConnection` and `Get-NetUDPEndpoint`. Restarting `hns` or `winnat` and widening `netsh int ipv4 set dynamicport` changed nothing on this machine; stopping the holder and keeping it out of startup did. Measured 2026-11-02: `SOOPLiveLauncher` listened on 26737, the only port in 24145-28240, every other window held listeners or exclusions, and with it stopped the reservation took 24145-28240 and Ubuntu came up with DNS, a 200 from registry.npmjs.org and the CPA port on loopback; its startup entry is disabled in `HKCU\...\Explorer\StartupApproved\Run`, so it comes back only when it is opened by hand.

[Developer Mode](https://learn.microsoft.com/en-us/windows/advanced-settings/developer-mode) enables development capabilities; it is not the WSL networking setting or a Defender exclusion. Do not infer that toggling it fixed connectivity when several settings changed together. Neither enabling it nor recording it in a memo makes it a prerequisite for this HTTP probe.

## Complete review evidence

Before dispatch, bind the target path and live digest to a fresh launch identity and the actual workspace/runtime home. Exercise the output route as well as the file reader: each enclosing tool call has its own output budget, and a sufficiently large inner budget cannot compensate for an outer truncation. Emit the raw text payload rather than serializing its wrapper. Require the complete artifact boundary, expected byte count and matching digest at the receiver; a reader receipt alone proves neither delivery nor review.

Use the invoked review workflow's existing intake, convergence and approval contract instead of maintaining a competing copy here. Record each actual process/session receipt and terminal verdict against its artifact identity. A changed artifact invalidates old coverage. A network repair authorizes retrying an intake, not inheriting an approval from a failed run.

Temporary workspaces, credential copies and process handles are owned runtime state. Record their location and process identity, verify that identity before cleanup, and invalidate stale handles after WSL shutdown or restart. Recreate only what the next proven step needs. Keep failure evidence and recovery notes local; publish the reusable procedure without session IDs, machine paths, credentials or historical verdicts.
