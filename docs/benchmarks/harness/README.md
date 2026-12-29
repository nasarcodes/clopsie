# Phone-run benchmark harness

Harness used for the scripted comparison (`docs/benchmarks/a03-10-task-phone-run-comparison.md`).
It runs the committed flows in `docs/benchmarks/phone-run-flows/` (top-level
`01..10-*.yaml`) on a dedicated Android test device and fails on the first failing flow or
assertion.

## Files

- `run-benchmark.mjs`: runner and result aggregation.
- `lib.mjs`: flow parser, agent-device translations, statistics helpers.
- `../phone-run-flows/`: the 10 static Android flows.

## Prerequisites

- Test device connected and authorized: `adb -s <device-serial> get-state` prints `device`.
- Clopsie signed release installed on the test device (measured build: `194cdc3`, versionCode 10003, `dev.3` line).
- A fresh temp Link state directory paired to the test device (never `~/.clopsie`), for example
  `<temp-state-dir>`. Pair with `clopsie bridge setup --serial <device-serial> --skip-install --pair-code <phone code>`
  using the phone's Clopsie > Link pairing screen, then turn on Clopsie > Settings > Agent Bridge
  after acknowledging the disclaimer and granting remote-control consent for that paired PC.
- Agent Bridge listening on phone port 47924, reachable from the PC on the LAN.
- No hidden display active on the test device: release any hidden-display leases and check
  `adb -s <device-serial> shell dumpsys display` lists only display 0. A hidden display steals
  input focus and breaks `launchApp` resets.
- Built `packages/agent-bridge/dist/mcp-server.js`:
  `pnpm --filter @clopsie/agent-bridge build`.
- Maestro CLI (<path-to-maestro>, measured 2.14.0).
- agent-device core CLI entry (measured 0.22.12; pass `--agent-device-bin <path-to-agent-device.mjs>`).
- Keep the phone awake and unlocked while it runs.
- Use only a dedicated test device with synthetic data. Never run this harness against a personal phone.

## Run

```bash
node docs/benchmarks/harness/run-benchmark.mjs \
  --device <device-serial> \
  --runs 3 \
  --tools phone-run,maestro,agent-device \
  --modes cold,warm \
  --state-dir <temp-state-dir> \
  --bridge-host <test-device-ip> \
  --bridge-port 47924 \
  --maestro-bin <path-to-maestro> \
  --agent-device-bin <path-to-agent-device.mjs> \
  --label "A03 194cdc3 signed release 10003" \
  --out <results.json>
```

Use `--flows 01,02` for a partial smoke run and `--help` for all options. The harness
writes the JSON after every completed run and exits nonzero on the first failure.

## What is measured

Reset before every task (excluded from task time): `pm clear` for OpenCalculator,
`am force-stop` for the other apps, wake display 0 (`keyevent 224`), unlock the
keyguard with a mid-screen swipe if it is showing, press Home on display 0
(`keyevent 3`), wait 1300 ms. Keep the phone awake and unlocked before starting
(for example set a long screen timeout) because a locked screen blocks app
launches and fails the flows.

- `phone-run` (cold column): one persistent `packages/agent-bridge/dist/mcp-server.js`
  process in the full profile (`CLOPSIE_BRIDGE_PROFILE=full`), `bridge_connect` over LAN,
  `eye_start` at 3 fps, then one MCP `phone_run` call per task. One tool call per task.
- `maestro / cold`: one `maestro --device <serial> test <flow>` CLI process per task
  (`ANDROID_SERIAL` set). Timing includes JVM and Maestro driver startup.
- `maestro / warm`: one long-lived `maestro mcp --no-viewer` process; each task is one
  `run` MCP tool call with the flow YAML. One unmeasured warm-up flow runs first.
- `agent-device / cold`: the core CLI per step (`open`, `press <selector> --settle`,
  `wait text`, `wait absent`, `close`), one Node CLI process per step. Timing includes
  every Node process start.
- `agent-device / warm`: one long-lived `agent-device mcp` process; the same per-step
  commands are sent as MCP tool calls in that process. One unmeasured warm-up flow runs
  first. Its daemon is shared by both agent-device modes.

Each flow includes its own not-visible check before the action (or before setup for
disappearance flows) and its awaited visible/not-visible assertion after the action, so a
passing flow proves the endpoints at runtime. A failed flow fails the harness.

## Read the results

The JSON stores every task sample (`ms`, `ok`, output bytes, step counts, and step logs),
plus per-task and total `medianMs`, `minMs`, `maxMs`, and `rangeMs` in `summary`. Warm
modes are separate from cold modes and must be reported separately; the report headline
states that cold Maestro and agent-device timings include process cold start.
