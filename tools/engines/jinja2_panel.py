#!/usr/bin/env python3
"""Render a Row-Template shell the way ov-panel or IDONT PANEL renders its
subscription page (v1.5.0).

TEST TOOLING. Nothing here ships in a release, and nothing here is either
panel's code. The ENGINE is the real one -- the installed Jinja2 package --
configured the way each panel configures it, as read from its source:

  ov-panel (primeZdev/ov-panel; backend/routers/sub.py):
      templates = fastapi.templating.Jinja2Templates(directory="frontend/templates")
      return templates.TemplateResponse("subscription.html", {
          "request": request, "name": user.name, "expiry_date": user.expiry_date,
          "total": user.total, "used": user.used, "is_active": user.is_active,
          "ovpn_download_links": ovpn_download_links,
      })
    Starlette builds that environment with autoescape=True (html, xml, json).
    There are NO custom filters and no globals. `expiry_date` is a
    datetime.date and is printed the way Jinja2 prints a date (str(): YYYY-MM-DD).
    `request` is a Starlette Request; here it is a plain object -- the shell
    must not depend on anything in it.

  IDONT PANEL (durwinam/IDONT-PANEL, a PasarGuard fork;
  app/templates/__init__.py, app/operation/subscription.py):
      Environment(loader=FileSystemLoader(["app/templates", <custom dir>]),
                  autoescape=True)
      filters: bytesformat, datetime, yaml, except, only
      global:  now() -> aware UTC datetime
      context: { user, brand_name, links, announce, announce_url, apps }
    `user` is SubscriptionUserResponse: attribute access, `status` is a
    str-valued Enum (UserStatus), aware datetimes for online_at / expire.

Usage:
    python jinja2_panel.py PANEL JOBS.json          PANEL = ov-panel | idont

JOBS.json is [{"template": PATH, "context": {...}, "out": PATH}, ...]. The
context's dates and datetimes are ISO strings; `now` (ISO, optional) pins
now() so a render is reproducible; `expiry_date` (ov-panel) is parsed into a
datetime.date exactly as SQLAlchemy hands it to the template. The first
failure is printed and the exit code is 1.
"""

import enum
import json
import math
import os
import sys
from datetime import date, datetime, timezone

try:
    from jinja2 import Environment, FileSystemLoader
except ImportError:  # pragma: no cover - reported to the caller
    sys.stderr.write("jinja2 is not installed (pip install jinja2)\n")
    sys.exit(3)


class UserStatus(str, enum.Enum):
    active = "active"
    disabled = "disabled"
    limited = "limited"
    expired = "expired"
    on_hold = "on_hold"


class Obj:
    """Attribute access over a dict; a missing attribute raises AttributeError,
    which Jinja2 turns into Undefined -- the same thing a pydantic model does
    for an attribute it does not have."""

    def __init__(self, fields):
        self.__dict__.update(fields)


def readable_size(size_bytes):
    if not size_bytes or size_bytes <= 0:
        return "0 B"
    names = ("B", "KB", "MB", "GB", "TB", "PB", "EB", "ZB", "YB")
    i = math.floor(math.log(size_bytes, 1024))
    p = math.pow(1024, i)
    return f"{round(size_bytes / p, 2)} {names[i]}"


def datetimeformat(value):
    if isinstance(value, int):
        value = datetime.fromtimestamp(value, tz=timezone.utc)
    return value.strftime("%Y-%m-%d %H:%M:%S")


def parse_dt(value, aware=True):
    if value is None:
        return None
    dt = datetime.fromisoformat(str(value).replace("Z", "+00:00"))
    if aware and dt.tzinfo is None:
        dt = dt.replace(tzinfo=timezone.utc)
    if not aware:
        dt = dt.replace(tzinfo=None)
    return dt


def parse_date(value):
    if value is None:
        return None
    if isinstance(value, str):
        return date.fromisoformat(value.strip())
    return value


def parse_ovpn_links(raw):
    if raw is None:
        return {}
    if isinstance(raw, dict):
        return dict(raw)
    return {k: v for k, v in raw}


def build_user(raw, status_enum=True):
    fields = dict(raw)
    if status_enum:
        fields["status"] = UserStatus(fields.get("status", "active"))
    for key in ("online_at", "created_at", "edit_at", "on_hold_timeout"):
        if key in fields:
            fields[key] = parse_dt(fields[key])
    if fields.get("expire") is not None and not isinstance(fields["expire"], int):
        fields["expire"] = parse_dt(fields["expire"], aware=not fields.pop("expire_naive", False))
    else:
        fields.pop("expire_naive", None)
    admin = fields.get("admin")
    fields["admin"] = Obj(admin) if isinstance(admin, dict) else None
    return Obj(fields)


def render_ov_panel(job):
    template_path = job["template"]
    ctx = dict(job.get("context") or {})
    ctx.pop("now", None)
    # Starlette's Jinja2Templates: autoescape ON for .html, nothing else.
    env = Environment(loader=FileSystemLoader([os.path.dirname(template_path)]), autoescape=True)
    context = {
        "request": Obj({"url": Obj({"path": "/sub/fixture"}), "base_url": "https://panel.example/"}),
        "name": ctx.get("name"),
        "expiry_date": parse_date(ctx.get("expiry_date")),
        "total": ctx.get("total"),
        "used": ctx.get("used"),
        "is_active": ctx.get("is_active"),
        "ovpn_download_links": parse_ovpn_links(ctx.get("ovpn_download_links")),
    }
    return env.get_template(os.path.basename(template_path)).render(context)


def render_idont(job):
    template_path = job["template"]
    ctx = dict(job.get("context") or {})
    pinned = parse_dt(ctx.pop("now", None))
    env = Environment(loader=FileSystemLoader([os.path.dirname(template_path)]), autoescape=True)
    env.filters.update({
        "datetime": datetimeformat,
        "bytesformat": readable_size,
        "except": lambda obj, *keys: {k: v for k, v in obj.items() if k not in keys},
        "only": lambda obj, *keys: {k: v for k, v in obj.items() if k in keys},
        "yaml": lambda obj: "" if not obj else json.dumps(obj),
    })
    env.globals["now"] = (lambda: pinned) if pinned else (lambda: datetime.now(timezone.utc))
    context = {
        "user": build_user(ctx.get("user") or {}),
        "brand_name": ctx.get("brand_name", ""),
        "links": list(ctx.get("links") or []),
        "announce": ctx.get("announce", ""),
        "announce_url": ctx.get("announce_url", ""),
        "apps": list(ctx.get("apps") or []),
    }
    return env.get_template(os.path.basename(template_path)).render(context)


RENDERERS = {"ov-panel": render_ov_panel, "idont": render_idont}


def render(panel, job):
    html = RENDERERS[panel](job)
    with open(job["out"], "w", encoding="utf-8", newline="") as fh:
        fh.write(html)


def main(argv):
    if len(argv) != 3 or argv[1] not in RENDERERS:
        sys.stderr.write("usage: jinja2_panel.py ov-panel|idont JOBS.json\n")
        return 2
    panel = argv[1]
    with open(argv[2], encoding="utf-8") as fh:
        jobs = json.load(fh)
    for job in jobs:
        try:
            render(panel, job)
        except Exception as exc:  # noqa: BLE001 - any failure is the answer
            sys.stderr.write(f"{job.get('template')}: {type(exc).__name__}: {exc}\n")
            return 1
    return 0


if __name__ == "__main__":
    sys.exit(main(sys.argv))
