# Architecture decisions

This file states the reasons behind agenv's language and window choices. The measurements live in [packaging/architecture-decision.json](../packaging/architecture-decision.json) and [packaging/benchmark-decision.json](../packaging/benchmark-decision.json), each naming the clean guests, snapshots and report digests it came from. Rerun them with `node scripts/qa.mjs --case architecture-evidence --variant happy --live <guest>` and `--case performance`.

## Engine language: Node, shipped as a single executable

agenv's engine stays JavaScript on Node, shipped as one Node single executable (`scripts/build-native.mjs`) that needs no Node, Git or checkout on the machine. A Rust port was measured, not argued. A Rust binary doing the same launch check (`bench/native-floor`, every packaged file verified against its sha256) was compared with the shipped binary on both clean guests, 10 runs each:

| Guest | Measure | Node single executable | Rust floor |
| --- | --- | --- | --- |
| Ubuntu 24.04.5, 2 vCPU | warm launch (median) | 59 ms | 12 ms |
| Ubuntu 24.04.5, 2 vCPU | cold launch (median) | 116 ms | not applicable |
| Ubuntu 24.04.5, 2 vCPU | idle with the window server | 95 MB | 1.2 MB |
| Ubuntu 24.04.5, 2 vCPU | binary on disk | 145 MB | 0.4 MB |
| Windows 11 26300, 4 vCPU | warm launch (median) | 136 ms | 55 ms |
| Windows 11 26300, 4 vCPU | cold launch (median, p95) | 1361 ms, 7478 ms | not applicable |
| Windows 11 26300, 4 vCPU | idle with the window server | 69 MB | 10.5 MB |
| Windows 11 26300, 4 vCPU | binary on disk | 97 MB | 0.3 MB |

The Rust floor is faster and far smaller, but no requirement agenv has asks for either: a person runs agenv a few times a day, and a 136 ms launch is not a reported problem. A port would rewrite every adapter, the planner and the executor and need a second parity suite. The decision is to keep Node and revisit when a measured requirement is missed. Two facts carry forward to that day: a Rust build must link the C runtime statically on Windows (`+crt-static`), because a clean Windows has no VCRUNTIME140.dll and the default build printed nothing there; and the Windows cold launch (median 1.4 s, p95 7.5 s) is the payload extraction on first run, which is the first thing to fix before considering a port.

## Window: the browser now, Tauri v2 when a shell is built

The founder's order is the web frontend first, so agenv opens its window in the person's own browser (`agenv ui`) and no PC shell is built now. Two shells were measured loading the same running `agenv ui` page, so the choice is ready when one is scheduled:

| Guest | Measure | Electron 45 | Tauri 2.12 |
| --- | --- | --- | --- |
| Windows 11 26300 | on disk | 357 MB | 3.0 MB |
| Windows 11 26300 | start to page loaded (median, p95) | 371 ms, 8190 ms | 438 ms, 2010 ms |
| Windows 11 26300 | idle, whole process tree | 254 MB | 297 MB |
| Ubuntu 24.04.5 | on disk | 274 MB | not built |
| Ubuntu 24.04.5 | start to page loaded (median, p95) | 200 ms, 551 ms | not built |
| Ubuntu 24.04.5 | idle, whole process tree | 580 MB | not built |

Tauri's binary is a hundredth of Electron's and its slowest start is a quarter of Electron's, while memory and median start are close because both draw with a Chromium engine (WebView2 on Windows). Tauri v2 is therefore where a shell starts, with the Node engine as its sidecar. It was not measured on Linux, where it needs WebKitGTK development headers this build host lacks, so the Linux side of that choice stays open until a Linux Tauri build is measured on the Ubuntu guest.

## Journey timings

From [packaging/benchmark-decision.json](../packaging/benchmark-decision.json): a full init, save and load journey over a 24-file profile, 30 runs per cohort on each clean guest. Median on Ubuntu 24.04.5 (2 vCPU) was 2647 ms cold and 2988 ms warm; on Windows 11 (4 vCPU) 7968 ms cold and 6924 ms warm. Running four independent changes at once was not faster on every cohort, so `--jobs` stays 1 by default.

## How the numbers were taken

`bench/measure.mjs` runs on each guest after a restore from its base snapshot, under the pinned Node used only as the timer. Launch time is wall clock from process start to the first complete line of output (cold empties the extraction cache first). Memory is the resident set of the process and every descendant after 10 seconds idle (Windows working set, Linux RSS). Window start is from process start to the page's load event. On Windows the windows open in the guest's signed-in desktop session through an interactive scheduled task, because a remote session has no desktop; on Ubuntu they open under a virtual X display with Electron's setuid sandbox installed as its package would install it.
