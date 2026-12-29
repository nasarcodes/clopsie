# clopsie

Cross-platform setup CLI and bundled Agent Bridge MCP stdio server for [Clopsie](https://github.com/nasarcodes/clopsie).

Clopsie gives AI agents local control of an Android phone over MCP. No cloud account, no telemetry, and no clone or manual build required.

## Requirements

- Node.js 20.19 or newer
- Android SDK platform-tools (`adb` on `PATH`, or `ANDROID_HOME` / `ANDROID_SDK_ROOT` set)
- An Android 8.0+ phone with USB debugging enabled for the one-time sideload

## Install the Android app

```bash
npx -y clopsie setup
```

The command resolves the latest `clopsie-v*` GitHub Release, downloads `clopsie-android-*.apk` and its `.sha256`, verifies the checksum, finds `adb` and one connected device, and runs `adb install -r`. It never prints or stores secrets and sends no telemetry.

Options:

| Option | Effect |
| --- | --- |
| `--version <tag>` | Install a specific release, for example `clopsie-v0.1.0-dev.3`, `v0.1.0-dev.3`, or `0.1.0-dev.3` |
| `--apk <path>` | Install a local APK with a matching `<path>.sha256` file |
| `--serial <serial>` | Target one device when several are connected |
| `--dry-run` | Show the release, checksum URL, adb and device without downloading or installing |

If `clopsie-v0.1.0-dev.2` or an older debug-signed preview is installed, uninstall once first (this deletes app data):

```bash
adb uninstall org.clopsie.app
```

Then run `npx -y clopsie setup` again.

## Pair the phone

In the phone app:

1. Open Clopsie -> Settings -> Agent Bridge, read and acknowledge the misuse disclaimer, and enable Agent Bridge.
2. Enable the Clopsie interaction capture accessibility service.
3. Open Clopsie -> Link, start Link service, create a pairing code, and note the certificate fingerprint.

On the PC:

```bash
npx -y clopsie pair --host <phone-lan-ip> --port 47923 --code <pairing-code> --fingerprint <phone-fingerprint>
```

Compare the SAS shown on the PC with the phone and confirm on the phone. Then allow remote control for this PC in Clopsie -> Settings -> Agent Bridge.

## Add the MCP server

Add this to your MCP client configuration:

```json
{
  "mcpServers": {
    "clopsie": {
      "command": "npx",
      "args": ["-y", "clopsie", "mcp"]
    }
  }
}
```

Or run it directly:

```bash
npx -y clopsie mcp
```

The full profile is available with `CLOPSIE_BRIDGE_PROFILE=full`, which adds the raw bridge and Eye tools plus `phone_run`. The default weak profile includes `phone_run` and the compact `phone_*` tools.

## Commands

```text
clopsie setup [options]   Download, verify, and install the Clopsie Android APK
clopsie pair [options]    Pair this PC with the phone over LAN TLS
clopsie mcp               Run the Clopsie Agent Bridge MCP stdio server
clopsie --version         Show this version
clopsie --help            Show this help
```

## License

Apache-2.0. See the Clopsie repository for `LICENSE`, `NOTICE`, and `THIRD_PARTY_NOTICES.md`.
