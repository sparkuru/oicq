
- linux: `LD_PRELOAD ./oicq.so`
- macos: `insert_dylib`
- windows: `dbghelp.dll` proxy, `hook v8::ScriptCompiler::CompileFunction`

## Layout

| Path | Contents |
| --- | --- |
| `src/core/` | config, logging, anchor matching, source splicing, payload embedding/writing, x86-64 length decoding |
| `src/platform/linux` | inline hook (14-byte `FF 25` + RWX trampoline), entry point |
| `src/platform/macos` | Dobby backend, arm64 patching, entry point |
| `src/platform/windows` | export table redirection, remote mapping, renderer bridge, entry point |
| `runtime/` | JS runtime (host / preload / UI / minimal payload) |
| `plugins/oicq-hello` | example plugin: a command + a custom tab |
| `experiments/forge/` | observation-surface consistency layer experiments (groups A/B/C/D + real QQ sampling) |
| `scripts/checksec.sh` | anti-detection self-check: interception surface, export surface, runtime libc view vs. raw syscall view |

## Build

```bash
cmake -S . -B build -DCMAKE_BUILD_TYPE=Release
cmake --build build -j
ctest --test-dir build --output-on-failure
./scripts/checksec.sh            # or cmake --build build --target checksec
```

Artifact: `build/oicq.so` (`oicq-nt.dll` on Windows, deployed under the name `dbghelp.dll`).

## Usage

```bash
OICQ_DATA_DIR=$PWD/.data LD_PRELOAD=$PWD/build/oicq.so /path/to/qq
```

| Env | Default | Effect |
| --- | --- | --- |
| `OICQ_DATA_DIR` | `~/.oicq` | data root; a relative path is ignored and falls back to `~/.oicq` |
| `OICQ_LOG` | `info` | `error` / `warn` / `info` / `debug` |
| `OICQ_TRACE` | unset | any value prints `[oicq]` init/worker stage markers to stderr |
| `OICQ_RUNTIME` | `auto` (embedded host) | `host` forces the full host, `minimal` keeps only the loader stub |
| `OICQ_TEMP_DIR` | system temp dir | parent of the written payload (`<dir>/oicq/`) |
| `OICQ_ANCHORS` | built-in table | anchor table override, e.g. `name=boot,length=62,marker=require(` |
| `OICQ_MAX_HITS` | `1` | `1` injects once, then only forwards; `0` injects on every hit (debugging) |
| `OICQ_INPLACE_SPLICE` | unset (safe splice) | `1` switches back to in-place rewriting |
| `OICQ_DRY_RUN` | unset | `1` only writes the payload, does not resolve symbols |
| `OICQ_AUTOINIT` | on | `0` disables start-on-load |
| `OICQ_UNSAFE_HOOK` | unset (refused) | `1` allows "restore-then-repatch" on a non-relocatable prologue |
| `OICQ_NO_UI` | unset (UI on) | `1` skips the renderer preload, keeping only the main-process host |
| `OICQ_RENDERER_PATH` | `renderer.js` next to the runtime | alternate renderer UI source file |
| `OICQ_KERNEL_HOOKS` | off | `1` installs the kernel-IPC bridge; builtin plugins that need it stay `unavailable` |
| `OICQ_FRAME_CAPTURE` | on | `0` makes the `kernel-capture` plugin `unavailable` |
| `OICQ_VERBOSE_CONSOLE` | off (warn/error only) | `1` also writes renderer info/verbose console output to runtime.log |
| `OICQ_SHIELD` | on | `0` disables the observation-surface consistency layer; verify with `scripts/checksec.sh` |
| `OICQ_SHIELD_HIDE` | empty | extra module names to hide from maps/smaps/dl_iterate_phdr, colon-separated |
| `OICQ_SHIELD_DEBUG` | off | `1` prints the consistency layer's own baseline to stderr |

On Linux QQ's own launcher strips unknown `OICQ_*` variables

use `config.json` -> `{"kernel":{"hooks":true}}` for the bridge and an isolated `HOME` for the data root when testing the real client.

UI: `Ctrl/Cmd+Shift+O` opens the panel, `Ctrl/Cmd+K` opens the command palette.

## Modes and config

`<data root>/config.json` selects one of two modes; the artifact (`oicq.so`) is
the same file in both.

| Mode | Renderer UI | Kernel bridge | Builtins | Test automation |
| --- | --- | --- | --- | --- |
| `common` (default) | panel, on | opt-in (`kernel.hooks`) | all | honoured |
| `bot` | off | forced on | only `bot.builtins` | ignored |

`bot` mode exists for a resident process: no DOM delivery, frames are the only
API surface, and the builtin allowlist keeps renderer-only plugins out. The
mode preset only fills keys the file does not set; two invariants are enforced
afterwards (a bot with the panel, or without the bridge, is rejected with a
warning). Unknown keys, wrong types and out-of-range numbers fall back to the
default and are logged as `config:` warnings instead of failing the boot.

Bot values are ordinary config, so a deployment can tune them per `HOME`:

- `bot.transport` — `unix` socket for the external bot process (`path: null`
  derives `<data root>/bot.sock`), or `none`.
- `bot.rate` — `privatePerSecond`, `groupPerMinute`, `burst`; `0` disables a
  limit. Exposed to builtins as `api.bot.rate(kind)`.
- `bot.rpc` — `timeoutMs`, `maxPending` for forged kernel frames.
- `bot.sender` — `main` / `login` / a `webContents` id.
- `bot.login.mode` — `frames` only; DOM login is not part of bot mode.

[`config.example.json`](config.example.json) lists every key with its default.

## Runtime directories

With `oicq.so` loaded, the runtime creates these paths outside the repository. 

`<data root>` is `OICQ_DATA_DIR` when it is absolute, otherwise `~/.oicq`;

`<temp>` is `OICQ_TEMP_DIR`, otherwise the system temp directory.

Effect when deleted:

- **data loss** — the content is user data and is not rebuilt.
- **stop first** — delete only after the client has exited; the file is reopened/recreated on the next run.
- **regenerated** — safe to delete at any time; recreated with defaults on next use.

| Path | Purpose | Effect |
| --- | --- | --- |
| `<data root>/` | data root; everything below lives here (mode `0700`) | data loss (recreated empty) |
| `~/.cache/oicq/recalled-media/` | `anti-recall-pro`: copies of recalled images and files kept outside the hidden root so the client can still read them | data loss |
| `<temp>/oicq/` | extracted JS payload: `boot.cjs`, `minimal.cjs`, `renderer.js`, `kernel.js`, `builtin-*.cjs` | regenerated on next start |

`plugins/`, `data/` and `logs/` are created on every start even when no plugin uses them;

the plugin-specific paths above only appear once the owning plugin runs (most of them only with `OICQ_KERNEL_HOOKS=1` or `kernel.hooks: true`).

## Install & deliverables

There is **no root `install.sh` / `release.sh`** (removed in `8781244`). Installing the
resident bot is two steps, both of which live under `bot/`:

1. Client: bring your own Linux QQ AppImage (3.2.18-37012 or 3.2.35-54395; both are
   verified in `bot/README.md` and `archive/bot/compat.md`) and the injector built here.
2. Front-end: `bot/deploy/install.sh --root <lab root> --client-home ~` — it runs
   `npm ci`, writes `config.json`, `~/.config/oicq/env`, and installs the two user units
   (`oicq-onebot`, `oicq-qq-lab`), then self-checks `/healthz`.

Tracked deliverables:

| Path | What |
| --- | --- |
| `runtime/` | embedded JS host, kernel bridge/RPC, bot store, inbound image registry, identity, login policy |
| `runtime/builtin/` | builtins: `bot-bridge`, `kernel-capture`, `no-update`, … |
| `bot/` | OneBot 11 front-end (independent Node process), deploy units, README |
| `scripts/` | `qq-upgrade-check.sh`, `qq-fault-inject.sh`, `qq-frame-shape.py`, `qq-check-listen.js`, `soak.sh`, `oicq-bridge-rpc.py` |
| `tests/` | `ctest` targets, including `bot_bridge_test`, `login_policy_test` |

`.gitignore` excludes exactly `bot/node_modules/`, `bot/config.json` and `bot/.state.json`
for the front-end; `archive/` and `docs/` never enter the repository.
