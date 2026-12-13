# Remote access

`metalearn --remote` (long forms `metalearn rc` and `metalearn remote-control`) lets you use metalearn from a phone. It runs `tailscale serve` in the foreground as a child process, proxying `https://<machine>.<tailnet>.ts.net:<port>` (the same port as the local server) to the server on `127.0.0.1`, and prints that Phone URL with the access token, plus a QR code of it.

Requirements: Tailscale on this computer and on the phone, signed in to the same tailnet, with MagicDNS and HTTPS certificates enabled for the tailnet (in the admin console's DNS page). The first load may take a few seconds while Tailscale issues the certificate.

Remote control can also be turned on while metalearn runs: press `r` in the terminal, or send `/rc` (or `/remote-control`) in the chat, which shows the Phone URL. A `/restart` or an installed update keeps it on, on the same URL.

## Things to know

- Anyone in your tailnet who has the URL can use metalearn, exactly as you can.
- The shell of a terminal exercise is not sandboxed and runs as you, so remote access exposes it to whoever has the URL. Start with `--no-run-code` if that is not what you want.
- Send `/rc off` (or `/remote-control off`) in the page to turn remote control off; sent from the phone, it asks first. Quitting metalearn also stops the proxy.
- The computer must stay awake while you use it from the phone.
- If metalearn is killed with SIGKILL, the `tailscale serve` child may outlive it: check `tailscale serve status` and remove it with `tailscale serve --https=<port> off`. metalearn never runs `tailscale funnel` or `tailscale serve reset`.
