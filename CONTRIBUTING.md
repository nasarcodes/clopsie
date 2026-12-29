# Contributing to Clopsie

Thanks for helping improve Clopsie.

Clopsie gives AI agents local control of an Android phone over MCP, plus screen
recording, Link transfer, and an offline AI model catalog. It is an independent
Apache-2.0 fork of Clipy Local. See `NOTICE` and `THIRD_PARTY_NOTICES.md` for
attribution.

## Ways to help

- Report bugs and feature requests through GitHub Issues. Include the device,
  Android version, steps, and expected behavior.
- Keep security problems private through [SECURITY.md](SECURITY.md), not public
  issues.
- Improve docs, tests, and code with focused pull requests.
- Use only synthetic data and a dedicated test device when testing phone flows.

## Layout

| Path | What it is |
| --- | --- |
| `android/` | Android app: Jetpack Compose, MediaProjection recording, Agent Bridge, Link, AI catalog |
| `packages/agent-bridge/` | PC-side Agent Bridge client, MCP server, and benchmark harness |
| `packages/agent-vision/` | Screen perception, Eye daemon, and AREC analysis |
| `packages/ai-catalog/` | Bundled models.dev catalog and provider adapters |
| `packages/link-core/` | Link v1 protocol, TLS pairing, discovery, and transfers |
| `packages/cli-foss/` | Windows CLI built with Bun |
| `packages/clopsie/` | Cross-platform `npx clopsie` setup, pair, and MCP CLI |
| `packages/capture/` | Screen capture helper used by the Windows CLI |
| `docs/contracts/` | Link v1 and Agent Bridge wire contracts |
| `docs/design/` | Feature design notes |
| `docs/benchmarks/` | Benchmark harness, flows, and measured results |
| `.opencode/skills/` | Vendored Android skills used by agent sessions |

## Development checks

You need Node.js 20.19 or newer and pnpm 10.18. Heavy builds, Android APK
assembly, Windows executable compilation, and full test suites run in GitHub
Actions. On a development laptop, keep local work to editing, git, and device
checks, and let CI produce build and test evidence.

TypeScript packages:

```bash
pnpm install --frozen-lockfile
pnpm run build:core
pnpm run typecheck:core
pnpm run test:core
pnpm run test:workflows
pnpm run licenses
node scripts/release-readiness.mjs
```

Android checks run in CI with:

```bash
cd android
./gradlew --no-daemon --stacktrace :app:testDebugUnitTest :app:lintDebug :app:assembleDebug
```

Windows CLI compile and smoke tests are in `.github/workflows/ci.yml`.

## Pull requests

- Keep each pull request to one change. Say what it does and how you tested it.
- Add or update tests for behavior changes.
- Keep workflows pinned to full action commit SHAs with a version comment in
  `.github/workflows/*.yml`, and run `node scripts/workflow-pins.test.mjs`.
- Update `THIRD_PARTY_NOTICES.md` for new dependencies and keep first-party code
  Apache-2.0 compatible.
- Do not add telemetry, ads, hosted-service calls, or secrets. Network access
  must stay on explicit user action.
- Never commit API keys, keystores, pairing private keys, or personal device
  details.

## Licence

Clopsie is licensed under Apache-2.0. By opening a pull request you agree that
your contribution is licensed under the same terms.

Everyone taking part follows the [Code of Conduct](CODE_OF_CONDUCT.md).
