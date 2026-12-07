# CLI options

```sh
metalearn [options]
```

| Flag | Meaning |
| --- | --- |
| `--model <spec>` | Tutor model; default `claude:claude-opus-5-5` |
| `--effort <level>` | `low`, `medium`, `high`, `xhigh` or `max`; default `medium` |
| `--port <n>` | Port; default 4318 (a free port if taken, unless given explicitly) |
| `--yolo` | Skip permission prompts |
| `--no-run-code` | The tutor cannot run code (no shell, no file writes), and terminal exercises are off |
| `--no-sandbox` | The tutor runs code without the OS sandbox; only permission prompts guard it |
| `--open` | Open the browser at startup |
| `-v`, `--version` | Print the version and exit |
| `-h`, `--help` | Print the usage and exit |

The server binds to `127.0.0.1` and prints a URL with an access token. In the terminal, `b` opens it in your browser, `c` copies the URL and Ctrl+C quits.

`$METALEARN_HOME` (default `~/.metalearn`) holds the data; see [Storage & privacy](./storage).
