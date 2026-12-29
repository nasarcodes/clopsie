# A03 10-task scripted comparison: phone_run, Maestro, agent-device

## Task 8 rerun with falsifiable flows (2026-12-26)

Headline: **Maestro and agent-device timings in the cold columns include process cold start** (one JVM per Maestro task, one Node CLI process per agent-device step). Warm-process runs are reported separately. Every flow passed every assertion on every run: 30/30 per tool and mode.

Date: 2026-12-26 (IST). Device: Samsung A03 (SM-A035F), Android 13 (API 33), main display 0 only (phonedriver hidden-display lease released). Host: Windows 11, PowerShell 5.1, Node 22.24.0, Java 23.0.2. Clopsie: signed release built from main `194cdc3`, versionName `0.1.0`, versionCode `10003` (`clopsie-v0.1.0-dev.3` line), installed on the A03; Agent Bridge on phone port 47924 over LAN, paired from a fresh temp Link state directory, Eye at 3 fps. Tools: Maestro CLI 2.14.0, agent-device 0.22.12 (core CLI and MCP), `phone_run` through `packages/agent-bridge/dist/mcp-server.js` in the full profile.

All results were measured on flows at commit `6df8c8f` (harness and tests from `91efc6f`) with the committed harness `docs/benchmarks/harness/run-benchmark.mjs` (usage: `docs/benchmarks/harness/README.md`). Reset before each task (not counted in task time): `pm clear` OpenCalculator or `am force-stop` the other apps, wake display 0, unlock if the keyguard is showing, press Home on display 0, wait 1300 ms. Each task was run 3 times per tool and mode in one session per tool/mode; a failed flow or assertion fails the harness.

### Results per task

Cells are median ms (min-max ms) over 3 runs. Every task passed 3/3 in every column (30/30 per tool and mode).

| Task | phone_run | Maestro cold | Maestro warm | agent-device cold | agent-device warm |
| --- | ---: | ---: | ---: | ---: | ---: |
| 01 open calculator | 792 (666-836) | 13834 (13558-21351) | 2690 (2294-2747) | 8275 (7176-20153) | 5960 (5583-6052) |
| 02 calculator clear | 5024 (5004-5150) | 30179 (29511-32050) | 17752 (17581-18241) | 17512 (16276-17820) | 12747 (12672-13071) |
| 03 calculator backspace | 5044 (5015-5117) | 30208 (29643-32545) | 17796 (17276-17921) | 16315 (16299-17906) | 12582 (12448-14093) |
| 04 open clock | 800 (749-868) | 22249 (22217-22827) | 10743 (9997-11048) | 8365 (7482-8770) | 5805 (5600-5907) |
| 05 clock alarm tab | 1465 (1451-1494) | 30950 (29463-32226) | 16785 (16133-17950) | 10083 (9844-10524) | 7330 (7165-7746) |
| 06 clock stopwatch tab | 1705 (1470-1736) | 26761 (26317-27189) | 15227 (14418-16088) | 10938 (10903-12337) | 8729 (8724-8783) |
| 07 clock timer tab | 1569 (1239-1634) | 28803 (28728-31002) | 17809 (17550-17857) | 9906 (9713-10233) | 7058 (7028-7320) |
| 08 clock world clock tab | 1620 (1426-1705) | 29230 (29148-32082) | 17649 (17632-18403) | 10493 (10081-10610) | 7153 (7147-8792) |
| 09 camera open | 743 (701-751) | 15484 (14216-15762) | 3447 (3386-3527) | 7342 (7281-7786) | 5909 (5791-6150) |
| 10 recorder open | 646 (501-667) | 16064 (15445-16246) | 3177 (3174-3298) | 7376 (7229-8726) | 5878 (5753-6880) |

### Totals

| Tool and mode | Passed | Total median ms | Total range ms |
| --- | ---: | ---: | ---: |
| phone_run (merged MCP full profile) | 30/30 | 19314 | 18896-19378 |
| Maestro cold (CLI per task, includes process cold start) | 30/30 | 245476 | 242329-257483 |
| Maestro warm (one `maestro mcp` process) | 30/30 | 123343 | 122715-123538 |
| agent-device cold (CLI per step, includes process cold start) | 30/30 | 108717 | 102839-122198 |
| agent-device warm (one `agent-device mcp` process) | 30/30 | 79460 | 79030-83366 |

### Warm-process support

- Maestro 2.14.0 supports a warm-process run through its MCP stdio server (`maestro mcp --no-viewer`): one long-lived JVM process, and each task is one `run` tool call with the flow YAML. One unmeasured warm-up flow runs before the timed passes.
- agent-device 0.22.12 keeps a daemon and also provides an MCP stdio server (`agent-device mcp`). The warm run keeps one MCP client process alive and sends the same per-step `open`, `press`, `wait`, and `close` calls used by the cold protocol, after one unmeasured warm-up flow. The cold run spawns one Node CLI process per step.
- `phone_run` uses one persistent MCP server, bridge connection, and Eye session; each task is one `phone_run` tool call.

### What the flows prove now

- Flows 01, 04, 09, 10 assert the target absent before `launchApp`, then wait for it to be visible and assert it visible.
- Flows 02 and 03 enter `1 ÷ 0 =` to produce the visible text `Can't divide by 0`, wait for it, then tap `AC` or `back space` and await and assert that the error text disappears. `AC` was on screen regardless of the tap before; the error text is not.
- Clock flows choose a deterministic setup tab because Samsung Clock restores its last tab. Flow 05 goes to Stopwatch, asserts `Add alarm` absent, then taps Alarm and awaits it. Flow 06 asserts `Lap` (Stopwatch only) appears after selecting Stopwatch. Flow 07 asserts `Minutes` (Timer only) after leaving Alarm and selecting Timer, not the shared `Start`. Flow 08 asserts `Add city` after leaving Alarm and selecting World Clock.
- `packages/agent-bridge/bench/flow-contract.test.ts` enforces the static flow contract in CI, and `packages/agent-bridge/bench/harness.test.ts` tests the flow parser, agent-device translations, and median/range helpers.

### Findings

- phone_run finished the 10 tasks in 19.3 s total median, 5.6x faster than cold agent-device (108.7 s), 4.1x faster than warm agent-device (79.5 s), 12.7x faster than cold Maestro (245.5 s), and 6.4x faster than warm Maestro (123.3 s).
- Warm Maestro cut the total median from 245.5 s to 123.3 s, mainly by removing per-task JVM and driver cold start; clock tasks still take about 10 to 18 s each because the flows now navigate between tabs with a setup tap and assert the real tab content.
- agent-device warm reduced the total median from 108.7 s to 79.5 s by removing per-step Node process starts; per-step daemon round trips and snapshot waits still dominate.
- Flow 01 first-run outlier in cold agent-device (20.2 s vs 7.2 to 8.3 s later) and the wider cold Maestro ranges are traced to first-use daemon/driver warm-up and device responsiveness, not a flow failure.

### Raw evidence and command

- Harness: `docs/benchmarks/harness/run-benchmark.mjs`; files `docs/benchmarks/harness/lib.mjs` and `docs/benchmarks/harness/README.md`.
- Raw JSON (outside the repo): `<temp-output-dir>/results-phone-run.json`, `results-maestro-cold.json`, `results-maestro-warm.json`, `results-agent-device.json`. Each stores every task sample, step logs, pass counts, medians, ranges, tool versions, and the reset protocol.
- One command pattern used for the recorded runs:

```bash
node docs/benchmarks/harness/run-benchmark.mjs --tools phone-run --runs 3 --state-dir <temp state dir> --out <results-phone-run.json>
node docs/benchmarks/harness/run-benchmark.mjs --tools maestro --modes cold,warm --runs 3 --maestro-bin <maestro.bat> --out <results-maestro.json>
node docs/benchmarks/harness/run-benchmark.mjs --tools agent-device --modes cold,warm --runs 3 --agent-device-bin <agent-device.mjs> --out <results-agent-device.json>
```

### Limits

- One device and 3 runs per tool and mode. Ranges are min-max over 3 samples.
- Cold Maestro and agent-device numbers include process cold start and should not be compared directly to warm-process numbers or to phone_run.
- Clock and camera timings depend on the installed apps (OpenCalculator, Samsung Clock, GrapheneOS Camera, OpenRecorder).

## Earlier single-run comparison (2026-12-24, superseded by the task 8 rerun above)

Date: 2026-12-24. Device: Samsung A03 (SM-A035F), Android 13 (API 33). Host: Windows 11, PowerShell 5.1, Node 22.24.0, Java 23.0.2. Clopsie: developer preview `clopsie-v0.1.0-dev.2` debug APK, SHA-256 `657a80520de236bc404575a74b3e4990c5525ffcff20b2d4b987f13e8720ea1e`, installed on the test device and paired over Link; Agent Bridge connected over ADB serial `<device-serial>`, Eye started at 3 fps. Tools: Maestro CLI 2.14.0, agent-device 0.22.12 (core CLI).

## What was measured

Ten synthetic, non-personal tasks were written as one Maestro YAML subset script each, using only `launchApp`, `tapOn`, `inputText` (not needed by these flows), `extendedWaitUntil`, and `assertVisible`. The flows are in `docs/benchmarks/phone-run-flows/`. They target Calculator, Clock, Camera, and OpenRecorder. No Settings tasks are included because the phone-side sensitive-package guard refuses actions in Settings regardless of PC settings.

Before each task the harness reset app state (clear data for Calculator, force-stop for the others), woke the main display, pressed Home on display 0, and waited 1.2 to 1.5 seconds. Reset time is not counted in task time.

- phone_run: one persistent Agent Bridge session; each task is one `phone_run` call through the merged code path (`executePhoneRun`, same as the weak MCP tool).
- Maestro: one `maestro test <flow.yaml>` CLI invocation per task. `ANDROID_SERIAL=<device-serial>` was set explicitly on this host. Timing includes JVM and Maestro driver startup per invocation.
- agent-device: the core CLI (`open`, `press --settle`, `wait text`, `close`) driven per step because installing the `@agent-device/maestro` plugin failed with `COMMAND_FAILED`. Timing includes one Node CLI process per step and one `close` call per task.

Model calls during execution are 0 for all three because the scripts were provided up front; this measures scripted tool execution, not an LLM-in-the-loop agent. Tool calls and output bytes show the round-trip cost a model would pay.

## Results

| Task | phone_run ms | Maestro ms | agent-device ms | phone_run steps | Maestro pass | agent-device pass |
| --- | ---: | ---: | ---: | ---: | --- | --- |
| 01 open calculator | 922 | 16385 | 9431 | 3 | yes | yes |
| 02 calculator clear | 1943 | 18913 | 14225 | 4 | yes | yes |
| 03 calculator backspace | 1969 | 18632 | 9721 | 4 | yes | yes |
| 04 open clock | 1310 | 22621 | 7499 | 3 | yes | yes |
| 05 clock alarm tab | 1581 | 27280 | 10055 | 5 | yes | yes |
| 06 clock stopwatch tab | 1278 | 29014 | 10545 | 5 | yes | yes |
| 07 clock timer tab | 1519 | 29778 | 8872 | 5 | yes | yes |
| 08 clock world clock tab | 1762 | 28827 | 10050 | 5 | yes | yes |
| 09 camera open | 1013 | 16065 | 6302 | 3 | yes | yes |
| 10 recorder open | 982 | 15429 | 5991 | 3 | yes | yes |

| Tool | Passed | Total ms | Average ms | Tool calls | Output bytes | Est. tokens (bytes / 4) |
| --- | ---: | ---: | ---: | ---: | ---: | ---: |
| phone_run | 10/10 | 14279 | 1428 | 10 (1 per task) | 3798 | 950 |
| Maestro CLI | 10/10 | 222944 | 22294 | 10 (1 per task) | 2437 | 609 |
| agent-device core CLI | 10/10 | 92691 | 9269 | 50 (4 to 6 per task) | 16109 | 4027 |

Maestro output bytes are low because its default console output hides snapshots and diff details; agent-device prints snapshots and diffs on every step, which is why its output and call count are higher.

## Findings

- phone_run completed the 10 scripted tasks in 14.3 s total, 6.5x faster than agent-device core CLI (92.7 s) and 15.6x faster than Maestro CLI (222.9 s) on this host. The gap is mainly process, daemon, and Maestro driver startup per invocation, not per-action device speed.
- phone_run used one tool call per task and 3.8 KB of output; agent-device used 50 calls and 16.1 KB; Maestro used 10 calls and 2.4 KB.
- A fail-closed edge showed up during development: launching immediately after pressing Home while the main display had no focused window returned `own_app_refused` ("Clopsie is in the foreground"). Waiting 1.2 s after Home before the first action removed the failures. A pinned picture-in-picture window on the main display also became the selected window until it was closed before the run.
- The Maestro driver failed to start until `ANDROID_SERIAL` was set to the A03 because two Android devices were connected to adb. That is a host setup note, not a flow failure.
- Agent Bridge and these flows operate on the main display (display 0). The phone's hidden display used by phonedriver was not the display the accessibility service read or drove.

## Limits

- One run per tool, 10 tasks, single device. Clock and camera results depend on the installed apps (de-Googled A03 with OpenCalculator, Samsung Clock, GrapheneOS Camera, OpenRecorder).
- No Settings tasks because of the phone-side sensitive-package guard. Arithmetic result text in Calculator is not exposed because it is an editable field, so Calculator tasks cover open, clear, and backspace only.
- `inputText` is implemented and unit-tested in phone_run but none of these 10 flows needed typing.
- Model calls and tokens are scripted-execution proxies; a separate LLM-in-the-loop run would be needed to measure model tokens end to end.
