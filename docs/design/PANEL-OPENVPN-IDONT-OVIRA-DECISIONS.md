# One adapter and one recipe per panel: ov-panel, IDONT-PANEL, Ovira (1.5.0)

Status: implemented in 1.5.0 (`tools/adapters/openvpn.mjs`, `tools/adapters/idont.mjs`,
`src/panels/openvpn/`, `src/panels/idont/`, `installer/panels/openvpn.sh`,
`installer/panels/idont.sh`, `installer/panels/ovira.sh`).

This note records what was read in each panel's own source, and what the adapter does with
it. Nothing here is inferred from a panel's documentation alone; each claim names the file
it came from.

## ov-panel — `primeZdev/ov-panel` (id `openvpn`)

**What the panel is.** FastAPI + Jinja2. `installer.py` installs to `/opt/ov-panel` and
writes `ov-panel.service` (`WorkingDirectory=/opt/ov-panel`,
`ExecStart=/root/.local/bin/uv run main.py`). `main.py` runs uvicorn with `reload=True`.

**What it gives the page.** `backend/routers/sub.py`:

```python
templates = Jinja2Templates(directory="frontend/templates")   # relative to /opt/ov-panel
@router.get("/{uuid}")          # prefix /{SUBSCRIPTION_PATH}
async def get_subscription(...):
    ...
    return templates.TemplateResponse("subscription.html", {
        "request": request, "name": user.name, "expiry_date": user.expiry_date,
        "total": user.total, "used": user.used, "is_active": user.is_active,
        "ovpn_download_links": ovpn_download_links,
    })
```

`ovpn_download_links` maps node name → `{base_url}{SUBSCRIPTION_PATH}/download/{uuid}/{node}`
for nodes that are enabled and reachable *at render time*. Starlette's `Jinja2Templates`
autoescapes by default. There is no `/info`, no `subscription-userinfo` header, no settings
row, no environment variable naming a template. The only file involved is
`frontend/templates/subscription.html`.

**Mapping (`native` = the context above).**

| Row field | Source | Rule |
|---|---|---|
| `title` | `name` | as the panel's own template titles itself |
| `enabled` | `is_active` | the panel's own verdict (crud clears it on expiry / quota) |
| `download` / `used` | `used` | one combined counter → `download`, `upload = 0`, `used` = sum |
| `total` | `total` | NULL stays **null** ("limit unknown"), never 0; a real 0 stays 0 |
| `expire` | `expiry_date` | a calendar DATE read as **UTC midnight**; past year 2099 → null |
| `online` / `lastOnline` | — | always false / unknown (the panel records no last-seen) |
| share links, announce, support, apps | — | empty: the panel exposes none of them |

**Activation (`installer/panels/openvpn.sh`).** The generated shell replaces
`/opt/ov-panel/frontend/templates/subscription.html` atomically after the original bytes are
saved under the Row-Template state directory (`$RT_ROOT/saved/ov-panel-subscription.html`),
never in the panel tree. The saved copy is **write-once**: the first capture saves it and
every later capture keeps it, so an operator's edited page (or a panel upgrade's new
template) is never adopted as "the original". A running unit is restarted once; a stopped one
is left stopped. Rollback and uninstall restore the original only while it still has the
saved SHA-256. A page that is neither the saved original nor Row-Template's is never
overwritten. Capabilities: `file_placement service_control static_verify`; `file_placement`
is the activation.

**Runtime.** `model.js` `PANELS` recognises `openvpn`; `live.js` `NO_POLL = ['openvpn']` makes
the poller stop before scheduling anything (there is nothing to poll). The OpenVPN download
addresses are carried as hidden data (`#ovpn-primary-links`) and are **not drawn as buttons
in 1.5.0** — an honest, documented limit.

## IDONT-PANEL — `durwinam/IDONT-PANEL` (id `idont`)

**What the panel is.** A PasarGuard fork. Installed under `/opt/idontpanel` (legacy
`/opt/pasarguardpro`); data in `/var/lib/idontpanel`; container `idontpanel`; `.env` read by
both the compose service (`env_file: .env`) and `config.py` (`env_file=".env"`,
`CUSTOM_TEMPLATES_DIRECTORY`, `SUBSCRIPTION_PAGE_TEMPLATE`, default
`subscription/index.html`). `app/templates/__init__.py` puts the custom directory first:
`FileSystemLoader([CUSTOM_TEMPLATES_DIRECTORY, "app/templates"])` with `autoescape=True`.

**Page context.** `subscription.py` passes what PasarGuard passes (`user`, `brand_name`,
`links`, `announce`, `announce_url`, `apps`); `/<token>/info` is the live endpoint. So the
adapter in `tools/adapters/idont.mjs` is the PasarGuard mapping with `livePath` set.

**Activation (`installer/panels/idont.sh`).** Same two steps as PasarGuard, against IDONT's
paths: place the page at `<templates>/row-template/index.html` (`CUSTOM_TEMPLATES_DIRECTORY`
or `DATA_DIR/templates`), append the marked block with
`CUSTOM_TEMPLATES_DIRECTORY`/`SUBSCRIPTION_PAGE_TEMPLATE` to `.env`, restart only if running.
Capabilities: `env_activation file_placement live_verify selection_read selection_write
service_control static_verify`. `.env` is read for those keys only, never printed, never
copied into a snapshot. The panel's own name/support URL are not read from its database.

**Runtime.** `idont` was added to `model.js` `PANELS`; the page polls `/<token>/info` like
PasarGuard, and like PasarGuard it reads an on-hold account's `on_hold_expire_duration`
(`live.js` `HOLDS_DURATION = ['pasarguard', 'idont']`, the same column
`tools/adapters/idont.mjs` `expireOf()` reads for the server-rendered page), so "starts on
first connection" and its duration survive a live repaint.

## Ovira — `Erfan-XRay/Ovira` (id `ovira`)

Closed-source Go binary (`burrow`, v2.7.0). Its subscription page is compiled in and themed
only through the panel's own settings (look/themes, accent, brand name, support/channel
URLs). No template file, directory, or environment override exists; the vendor's own
subscription docs say so. So the registry holds `ovira: { status: 'planned', adapter: null }`,
the builder refuses it, and `installer/panels/ovira.sh` only detects it and returns
`NOT_APPLICABLE` for every change — it never edits the panel.

## Summary

| Panel | Engine | Activation | Live refresh | In installer |
|---|---|---|---|---|
| ov-panel (`openvpn`) | Jinja2 | replace one template file (original saved/restored) | no — no endpoint | yes, 7 capabilities |
| IDONT-PANEL (`idont`) | Jinja2 | `.env` marked block + placed page | yes, `/<token>/info` | yes, 7 capabilities |
| Ovira (`ovira`) | — | none possible | — | detect only, not in the matrix |
