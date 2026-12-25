# Emulator results — 1.5.0 (openvpn, idont, ovira)

> Status: **executed, 38/38 pass** — first run 2026-12-23 19:26, re-run
> 2026-12-24 20:38 (local) against the final tree, same 38/38
> (`work/emu/results-final.json`). This record describes the state of the tree
> at that run; re-run `node work/emu/emu.mjs` after any change to the installer
> library or the three new adapters.

There is no VPS behind this release, so the three new panel adapters were
exercised on a throwaway "Linux-like" host built under a temp directory. The
emulator drives the **shipping** code — `installer/lib/row-template.sh`,
`installer/lib/transaction.sh` and the adapters in `installer/panels/*.sh`
behind the frozen interface — and doubles only what a Windows host cannot
provide:

- **systemd** — a state-dir shim (`units/<name>` = active|inactive,
  `units/list` = `list-unit-files` output, `units/calls.log` = every call);
- **docker** — a state-dir shim (running flag, image, call log, restarts);
- **curl / wget** — denied and logged, so any network attempt fails the run;
- **flock** — a shell double only when the host has none (Git Bash on Windows).

Nothing else is stubbed: detection reads the real layout files under the
emulated host, activation writes real bytes, the engine records snapshots in
its real backup directory.

## Result

| Panel | Checks | Pass | Notes |
| --- | --- | --- | --- |
| `openvpn` (primeZdev/ov-panel) | 19 | 19 | Jinja2 page, file placement + service control, no live verify |
| `idont` (durwinam/IDONT-PANEL) | 11 | 11 | docker-compose layout, `.env` activation, live verify on |
| `ovira` (Erfan-XRay/Ovira) | 8 | 8 | detect-only, every verb refuses with UNAVAILABLE (2) |
| **Total** | **38** | **38** | `work/emu/results.json` and the final-tree re-run `work/emu/results-final.json`, `exit=0` |

## What each panel proved

### openvpn — `primeZdev/ov-panel`

`ov-panel` renders its subscription page through a Jinja2 template
(`frontend/templates/subscription.html`) and has no JSON `/info` endpoint, so
its capabilities are exactly `file_placement service_control static_verify`.

- **Detection** — empty host → `NOT_APPLICABLE (3)`; one signal only →
  `FAILURE (1)`; the official layout → `OK (0)` with two agreeing signals
  (`/etc/ov-panel` config + unit + `ov-panel` binary).
- **Capabilities** — `file_placement service_control static_verify`; no
  `live_verify`. `live_verify` returns `UNAVAILABLE (2)` because the panel has
  no `/info` endpoint.
- **Activation** — `rt_panel_activate` returns `auto` (transaction engine): the
  original `subscription.html` is saved **beside the install root**, not inside
  the panel tree; the page is replaced by the generated `sub.html`; the placed
  page is byte-identical to the generated file; static verify passes.
- **Service control** — activation reconciles the running panel: one
  `daemon-reload`, at most one restart (the engine may have placed first);
  switching design (`row → arcade`) re-places the page and restarts again.
- **Restore / uninstall** — `rt_panel_restore_state` agrees with the page it
  finds; `uninstall_template` restores the original and removes the saved copy;
  a second uninstall is `NOT_APPLICABLE (3)` and leaves the page untouched.
- **Stopped unit** — the page is still replaced, but the service is **not**
  restarted or started.
- **Operator edit guard** — an edited page (not the snapshot) makes verify
  fail, install refuse, and the page stays untouched.
- **Network** — no attempt was logged.

### idont — `durwinam/IDONT-PANEL`

IDONT-PANEL is a PasarGuard fork that runs from docker compose
(`/opt/idontpanel`, data in `/var/lib/idontpanel`). It has the full capability
set: `env_activation file_placement live_verify selection_read
selection_write service_control static_verify`.

- **Detection** — the docker-compose layout is `OK (0)` and mode is `docker`
  (the compose project runs `idont/panel`).
- **Activate** — `auto`: the page is placed under the data dir at
  `templates/row-template/index.html`, and one marked block is added to `.env`.
  Every operator line is kept intact (a `SUDO_PASSWORD` value present in the
  fixture never appears in the output — **no secret is printed**).
- **Restart** — the container is recreated through
  `docker compose up -d` (`ps --filter label=com.docker.compose.project=idontpanel`).
- **Verify** — static verify passes after activation; the activation prints
  the expected "Restarting IDONT PANEL to apply the subscription page setting…"
  notice once.
- **Rollback / uninstall** — `rt_cmd_rollback --auto` restores the backed-up
  state (`.env` and page); `uninstall_template` restores `.env` byte-exact and
  removes the page.

### ovira — `Erfan-XRay/Ovira`

Ovira is closed-source Go: its subscription page is built into the binary and
themed only through Ovira's own settings. The adapter is therefore **detect-only**.

- **Detection** — `OK (0)` from config + unit + binary signals.
- **Capabilities** — `SUCCESS` with no tokens.
- **Every mutating verb refuses with `UNAVAILABLE (2)`** —
  `install_template`, `verify`, `backup_state`, the transaction engine (which
  refuses before mutating anything) — and `uninstall_template` is the same
  `UNAVAILABLE (2)`. The message is the user-facing one: "Row-Template cannot
  install a page on Ovira; its subscription page is built into the binary and
  themed only through Ovira's own settings".
- **No side effects** — installing nothing left the Ovira config
  byte-identical, and detection wrote nothing into the Ovira tree and started
  nothing.

## Reproducing

```
node work/emu/emu.mjs --json work/emu/results.json
```

Run from the repository root. The emulator exits non-zero if any check fails;
`work/emu/results.json` is the machine-readable record, one
`{panel, name, ok, detail}` object per check.
