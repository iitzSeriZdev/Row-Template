/* The ov-panel (primeZdev/ov-panel) adapter.
 *
 * ov-panel is an OpenVPN-only panel. Its subscription page is ONE Jinja2 file
 * rendered by FastAPI (backend/routers/sub.py):
 *
 *     templates = Jinja2Templates(directory="frontend/templates")
 *     return templates.TemplateResponse("subscription.html", {
 *         "request": request, "name": user.name, "expiry_date": user.expiry_date,
 *         "total": user.total, "used": user.used, "is_active": user.is_active,
 *         "ovpn_download_links": ovpn_download_links,
 *     })
 *
 * There is no /info endpoint, no `subscription-userinfo` header and no
 * settings row: the page context IS every fact the panel gives a subscriber.
 * This file's `native` shape is therefore exactly that context (minus the
 * Starlette `request` object):
 *
 *     { name, expiry_date, total, used, is_active, ovpn_download_links }
 *
 * `ovpn_download_links` is { node name: absolute download URL } for the nodes
 * that are enabled AND currently reachable (backend/routers/sub.py).
 *
 * THE DECISIONS, ONE BY ONE (docs: src/panels/openvpn/prelude.jinja2)
 *
 *   enabled       `is_active`. ov-panel's crud sets is_active false once
 *                 expiry_date passes or a quota is exhausted, so this is the
 *                 panel's own verdict, not a re-derivation.
 *
 *   used/download `user.used` is the panel's ONE combined counter (nullable
 *                 BigInteger). Like PasarGuard, the combined figure goes in
 *                 `download`, `upload` is 0 and `used` is their sum, which is
 *                 `user.used` exactly. No split is invented. NULL is unknown
 *                 (null), never 0 — "0 bytes used" is a claim the panel did
 *                 not make. A NEGATIVE value is an untrustworthy counter and
 *                 becomes null (contract rule 4).
 *
 *   total         `user.total` nullable. NULL is NOT turned into 0: in the Row
 *                 contract total=0 means "unlimited", and ov-panel never says
 *                 that. NULL stays null ("limit unknown"); the page then shows
 *                 the used figure without a bar. A real 0 is kept as 0 (the
 *                 panel does store that; crud treats used > total as exhausted).
 *
 *   expire        `expiry_date` is a calendar DATE (backend/db/models.py:
 *                 `expiry_date: Mapped[date]`), not an instant, and it is
 *                 NOT NULL. A date has no time of day; the panel itself does
 *                 not pick one. We read it as UTC MIDNIGHT so the page never
 *                 says "expired" before the day is over in UTC — the reading
 *                 that matches how the panel's crud compares dates. Row's
 *                 EXPIRE_MAX (4.1e9, year 2099) therefore caps real dates; a
 *                 date past 2099 is reported as unknown (null) by the
 *                 contract's range rule, not clamped to a fake year.
 *
 *   online        false, always. ov-panel records no last-seen timestamp
 *                 anywhere in the subscription data; online is never inferred.
 *   lastOnline    null — unknown.
 *
 *   the rest      subUrl / subJsonUrl / subClashUrl / announce / supportUrl are
 *                 empty: the panel exposes none of them to the page. title is
 *                 the subscriber's name (`name`): that is what the panel's own
 *                 template titles itself with (`<title>{{ name }}`).
 *
 *   links         EMPTY. Row's island `links` are proxy SHARE links the page's
 *                 explorer turns into copyable / QR configs (vmess://, vless://,
 *                 ...). ov-panel hands its page a map of .ovpn DOWNLOAD URLs
 *                 instead; an https:// URL is not something the explorer can
 *                 parse into a config, so it does not belong in `links`. The
 *                 map still reaches the page, losslessly, as its own data:
 *                 the prelude turns `ovpn_download_links` into `rt_links`
 *                 ({name, url} rows) and the extension writes them into
 *                 `<div id="ovpn-primary-links" hidden>` as one
 *                 `<i data-name data-url>` per node (both escaped by the
 *                 autoescape block). The layout's own `#links-source` (which
 *                 would read this `links`) is therefore empty on ov-panel.
 *                 1.5.0 LIMITATION: the runtime does not render
 *                 #ovpn-primary-links yet; the rows are present in the page
 *                 as data only (documented in the compatibility matrix).
 *
 * NO LIVE POLLING. livePath returns null: ov-panel has no info endpoint, so
 * the page is rendered once per request and the runtime must not poll
 * (src/scripts/live.js NO_POLL halts the poller for this panel id).
 */

import { assertModel, MODEL_FIELDS, EXPIRE_MIN, EXPIRE_MAX } from '../contract.mjs';

export const id = 'openvpn';
export const emitter = 'jinja2';

function asCount(value) {
  if (value === null || value === undefined || value === '') return null;
  const n = Number(value);
  return Number.isFinite(n) ? Math.trunc(n) : null;
}

function asText(value) {
  return typeof value === 'string' ? value : '';
}

/* `YYYY-MM-DD` (a Python date serialised by Jinja2's str()) -> epoch SECONDS
 * at 00:00:00 UTC. Returns null for anything that is not a real calendar date;
 * the caller leaves an unreadable expiry unknown rather than guessing. */
export function dateToEpochSeconds(value) {
  if (typeof value !== 'string') return null;
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(value.trim());
  if (!m) return null;
  const y = Number(m[1]);
  const mo = Number(m[2]);
  const d = Number(m[3]);
  const ms = Date.UTC(y, mo - 1, d);
  const back = new Date(ms);
  /* Reject 2026-02-31 and friends: Date.UTC rolls them over. */
  if (back.getUTCFullYear() !== y || back.getUTCMonth() !== mo - 1 || back.getUTCDate() !== d) return null;
  return Math.floor(ms / 1000);
}

/* ov-panel page context -> Row's normalized model. */
export function island(native) {
  if (native === null || typeof native !== 'object' || Array.isArray(native)) {
    throw new Error('openvpn: native payload must be an object');
  }

  const rawUsed = asCount(native.used);
  const download = rawUsed === null || rawUsed < 0 ? null : rawUsed;
  const upload = download === null ? null : 0;
  const used = download === null ? null : download + upload;

  const rawTotal = asCount(native.total);
  /* null = the panel gave no limit (NOT unlimited); a negative value is not a
     byte count. 0 is kept: the panel really stores it. */
  const total = rawTotal === null || rawTotal < 0 ? null : rawTotal;

  let expire = dateToEpochSeconds(native.expiry_date);
  if (expire !== null && (expire < EXPIRE_MIN || expire > EXPIRE_MAX)) expire = null;

  const name = asText(native.name);

  /* ovpn_download_links ({node: url}) is NOT mapped into `links`: those are
     .ovpn download URLs, not share links the explorer can parse. The page
     carries them in its own #ovpn-primary-links data element instead; a
     malformed map is simply not rendered as rows, so nothing here reads it. */
  const links = [];

  const model = {
    enabled: native.is_active === true,
    online: false,
    download,
    upload,
    used,
    total,
    expire,
    lastOnline: null,
    /* The panel gives the page no URL of its own: it is served at
       /<SUBSCRIPTION_PATH>/<uuid>, which the page does not learn. */
    subUrl: '',
    subJsonUrl: '',
    subClashUrl: '',
    title: name,
    supportUrl: '',
    announce: '',
    jalali: false,
    links,
  };

  const known = new Set(MODEL_FIELDS.map((f) => f.key));
  for (const key of Object.keys(model)) {
    if (!known.has(key)) throw new Error(`openvpn: model gained an unknown field ${key}`);
  }

  return assertModel(model);
}

/* No info endpoint exists on ov-panel. null = do not poll. */
export function livePath() {
  return null;
}

export const adapter = {
  id,
  emitter,
  island,
  livePath,
};
