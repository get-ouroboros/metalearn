# CLI options

```sh
metalearn [rc|remote-control|update] [options]
```

| Flag | Meaning |
| --- | --- |
| `--model <spec>` | Tutor model; default `claude:claude-opus-5-5`. `agy:<id>` runs a Google Antigravity model; see [Antigravity models](#antigravity-models) |
| `--effort <level>` | `low`, `medium`, `high`, `xhigh` or `max`; default `medium`. Not used by agy models; their id carries the effort |
| `--port <n>` | Port; default 4318 (a free port if taken, unless given explicitly) |
| `--yolo` | Skip permission prompts |
| `--no-vm` | No terminal exercises in a Linux VM in the browser (on by default, also with `--no-run-code`). See [VM exercises](./running-code#vm-exercises) |
| `--no-run-code` | The tutor cannot run code (no shell, no file writes) and host terminal exercises are off. [VM exercises](./running-code#vm-exercises) stay on unless `--no-vm` |
| `--no-voice` | No [voice calls](./voice-calls) (on by default; they need an ElevenLabs API key, entered in the page) |
| `--no-sandbox` | The tutor runs code without the OS sandbox; only permission prompts guard it |
| `--open` | Open the browser at startup |
| `--remote` | Also serve the page to your tailnet over HTTPS via Tailscale, for a phone; prints the Phone URL and a QR code. `rc` and `remote-control` as the first argument mean the same. See [Remote access](./remote-access) |
| `--check` | With `metalearn update`: only check for a new release, don't install it |
| `-v`, `--version` | Print the version and exit |
| `-h`, `--help` | Print the usage and exit |

`metalearn update` downloads and installs the latest release from the terminal; `metalearn update --check` only checks. In a source checkout it reports new upstream commits instead.

The server binds to `127.0.0.1` and prints a URL with an access token. In the terminal, `b` opens it in your browser, `c` copies the URL and `r` turns on remote control (`/rc off` in the page turns it off), Ctrl+C quits.

`$METALEARN_HOME` (default `~/.metalearn`) holds the data; see [Storage & privacy](./storage).

## Antigravity models

`--model agy:<id>` runs the tutor on a Google Antigravity model. You need the `agy` CLI (1.5.5 or later) installed and signed in; `agy models` lists the ids, and the effort is part of the id (`--effort` is ignored).

Limits compared with Claude:

- The agy tutor runs read-only in agy's sandbox, so it can't run code or set host terminal exercises. [VM exercises](./running-code#vm-exercises) still work.
- On Linux, the read-only sandbox has its own loopback and can't reach metalearn's tools on `127.0.0.1`, so the agy tutor works on macOS only for now.
