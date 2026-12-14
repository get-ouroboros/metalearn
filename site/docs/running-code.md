# Running code & terminal exercises

## Running code

By default the tutor has **Bash, Write and Edit** for exercises. It can run your submitted code, compare the real output with your prediction, and write small test harnesses. Its working directory is the workspace's `scratch/` folder, and Bash runs in Claude Code's OS sandbox:

- Writes are allowed only in `scratch/`. `references/` is explicitly denied.
- There is no network, including the hosts of your link references. Only the tutor's own `WebFetch` can reach those.
- Common credential stores are unreadable: `~/.ssh`, `~/.aws`, `~/.gnupg`, `~/.config/gh`, `~/.netrc`, `~/.docker`, `~/.kube` and `~/Library/Keychains`.
- Commands can't escape the sandbox, because `allowUnsandboxedCommands` is off.

A hook also confines Write and Edit to `scratch/`, resolving symlinks. Commands still go through the permission mode: auto mode by default, where Claude Code's classifier approves safe calls and asks you about the rest (none under `--yolo`).

Use `--no-sandbox` where the sandbox can't run, or `--no-run-code` to turn code running off. See [CLI options](./cli).

## Terminal exercises

At placement the tutor decides from the topic whether the workspace is *technical preparation* (hands-on with a shell: Linux, git, Docker, cloud CLIs, networking tools, build toolchains; not history, maths theory or languages) and records it with `skill_map_save`. Only then may it set an exercise in the `terminal` format.

You get a terminal in the chat, and each command you type runs in a persistent bash in the workspace's `scratch/` folder, the tutor's own working directory, where it prepares the task's files.

::: danger The terminal shell is real and not sandboxed
It runs with your own permissions on your computer, with a minimal environment (no API keys or tokens are passed to it). The OS sandbox described above does not apply to it.
:::

- Each command is limited to 30 s.
- There is no TTY (no editors, pagers or password prompts) and stdin is empty.
- The shell keeps its directory and variables between commands.
- The server logs every command with its output, exit code and directory in `metalearn.db`, and sends the log to the tutor with your submission, so it grades what you did, not only the end state.

`--no-run-code` turns host terminal exercises off, because the tutor prepares and inspects the scratch folder with its own tools. The 30 s limit and the missing TTY apply to this host shell only; a [VM exercise](#vm-exercises) has neither.

## VM exercises {#vm-exercises}

The tutor can set a terminal exercise's `environment` to `vm`. The commands then run in a throwaway Alpine Linux VM inside your browser (unkernel, Linux compiled to WebAssembly) instead of on your computer, as the user `user` with passwordless `sudo`, so the task can be destructive or need root.

Unlike the host shell, this is a real terminal: ouroboros's xterm.js terminal view in the page, on a pty in the VM, running bash. Editors (`vi`), pagers (`less`, `git log`), `top`, `watch`, `kubectl exec -it` and `kubectl edit` work, Ctrl-C reaches the program, and a command has no time limit.

- The tutor writes a `setup` script that the page runs as root in a fresh VM before the terminal opens, and optionally a `verify` script that runs when you submit.
- The page reports every command to the server, which logs it like a host command. Bash marks where each command starts and ends (OSC 133 sequences carrying a per-session nonce, so a program's output can't fake one), and the page logs the command line, its output with escape codes stripped, the exit code and the directory. A full-screen program such as `vi` is logged by its command and a note, since its screen is cursor noise.
- A page reload boots the VM afresh and runs `setup` again; the log marks it.
- A plain VM has only Alpine's base system plus bash for the terminal (installed at boot). The tutor can opt in to `git`, configured for the learner, with a helper for building repositories, remotes and merge conflicts in `setup`. The page installs it before `setup`.

VM exercises are on by default. The server serves the Alpine image and a proxy to Alpine's package mirror under `/ext/learn/vm/`, and the page's Content-Security-Policy allows WebAssembly and `blob:` workers. `--no-vm` turns them off. `--no-run-code` does not: they run entirely in your browser, so the tutor can set them without running anything itself. The first one downloads the Alpine image to `~/.cache/unkernel`.

## Multi-node labs

For topics that need several machines (ssh between hosts, networking, clustering) the tutor can set `vm_nodes`: two or three named nodes, each its own VM in your browser with a terminal tab, on a lab network where they reach each other by name. Nothing else is reachable.

`setup` and `verify` run on every node with `ML_NODE` and `ML_NODES` set, and each logged command records its node. With `k3s`, the first node is the server and the others join as agents. Each node costs browser memory, so the tutor uses them sparingly.

## Kubernetes (k3s)

The tutor can opt in to `k3s`: a single-node Kubernetes cluster in the VM (k3s from Alpine's community repository, with `kubectl` for you and for the tutor's setup), for Kubernetes exercises. It takes a few minutes to start.

- **Browser support.** k3s needs unkernel's multi-CPU kernel, which a browser runs only on a cross-origin isolated page. metalearn serves its page that way when VM exercises are on (`Cross-Origin-Opener-Policy` and `Cross-Origin-Embedder-Policy: credentialless`), so it works in a browser that supports it (current Chrome or Edge). Elsewhere, provisioning fails with a message that says so.
- **Images.** Pods can pull only a short list of Docker Hub images (`busybox`, `alpine`, `nginx`, `httpd`, `redis`, and k3s's own pause and CoreDNS), which the server proxies under `/ext/learn/vm/registry`.
- **Cache.** The server keeps the immutable downloads (Alpine `.apk` packages, registry blobs and manifests fetched by digest, verified against their digest) on disk in `metalearn/vm` next to unkernel's cache and lets the browser cache them, so a later VM boots without fetching them again. `METALEARN_VM_CACHE_MAX_MB` (default 2048) caps that directory, and the least recently used files go first.
- **Limitations.** NetworkPolicy is not enforced, and there is no hostPort, LoadBalancer, Ingress, metrics-server or default StorageClass.
