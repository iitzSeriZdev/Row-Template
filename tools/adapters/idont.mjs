/* The IDONT PANEL (durwinam/IDONT-PANEL) adapter.
 *
 * IDONT PANEL is a fork of PasarGuard. Its subscription page is rendered with
 * the SAME Jinja2 environment shape PasarGuard uses (app/templates/__init__.py:
 * Environment(FileSystemLoader(dirs), autoescape=True), filters bytesformat /
 * datetime / now), and the page context (app/operation/subscription.py
 * _build_subscription_body_payload) is:
 *
 *     { user, brand_name, links, announce, announce_url, apps }
 *
 * `user` is SubscriptionUserResponse (app/models/user.py): id, username,
 * status (UserStatus enum), used_traffic, lifetime_used_traffic, data_limit,
 * expire, on_hold_expire_duration, on_hold_timeout, online_at, created_at,
 * edit_at, group_ids, hwid_limit, ... and `ip`. `admin`, `note`,
 * `auto_delete_in_days`, `subscription_url`, `proxy_settings` are exclude=True
 * and never reach the template. `brand_name` is the admin's custom variable
 * IDONTPANEL_BRAND_NAME.
 *
 * The `native` shape this adapter reads is that context (or an /info-like
 * payload of the same fields):
 *
 *     { user: {...}, brand_name, links, announce, announce_url, apps,
 *       headers?: {...},       (optional: an /info response carries a
 *                               subscription-userinfo header; the page
 *                               context does not)
 *       admin?: { profile_title, support_url }   (only if a caller has it) }
 *
 * THE TRAP THIS FILE CLOSES
 *
 * The page context has NO subscription_url (exclude=True on the model) and no
 * profile-url header. PasarGuard's adapter could fall back to the
 * `profile-web-page-url` header; IDONT's page never sees one. When the fixture
 * has no header, subUrl is the EMPTY STRING — "use the page's own URL" — which
 * is what the shipped prelude does, never a guessed path.
 *
 * THE RULES, AS ON PASARGUARD (the page is the same engine, the same model)
 *
 *   enabled       status is any of active / limited / expired / on_hold
 *                 (only `disabled` is off). Unknown status is refused.
 *   download      used_traffic (one combined counter), upload 0, used = sum.
 *   total         data_limit: null or 0 = unlimited = Row's 0.
 *   expire        on_hold: -on_hold_expire_duration when > 0, else unknown
 *                 (null; IDONT, like Rebecca, may omit the duration and the
 *                 context has nothing else) — never "never expires".
 *                 otherwise: epoch seconds (number) or ISO datetime.
 *   online        online_at within 120 s of the pinned clock (`native.now`
 *                 ms, else the wall clock). Never true when lastOnline is null.
 *   title         brand_name (the operator's service name) when the panel
 *                 supplies one, else the subscriber's username — the same
 *                 order as PasarGuard's page title (prelude.jinja2).
 *   supportUrl    nothing in the page context carries it (admin is excluded),
 *                 unless a caller passes native.admin.support_url. The
 *                 panel's own "https://t.me/" default counts as none.
 *   announce      announce as given (the payload builder already formatted it
 *                 against its variables).
 *   links         links as given (already includes the additional links).
 *   jalali        false; calendars are the page's own toggle.
 *   subJsonUrl /
 *   subClashUrl   empty: IDONT exposes no JSON/Clash subscription equivalent.
 *
 * THE PAGE'S NAME (src/panels/idont/prelude.jinja2) follows the same order.
 */

import { assertModel, MODEL_FIELDS } from '../contract.mjs';

export const id = 'idont';
export const emitter = 'jinja2';

const ONLINE_WINDOW_MS = 120 * 1000;
const STATUSES = ['active', 'disabled', 'limited', 'expired', 'on_hold'];
const SUPPORT_PLACEHOLDERS = ['https://t.me/', 'https://t.me', 'http://t.me/', 'http://t.me'];

function asCount(value) {
  if (value === null || value === undefined || value === '') return null;
  const n = Number(value);
  return Number.isFinite(n) ? Math.trunc(n) : null;
}

function asText(value) {
  return typeof value === 'string' ? value : '';
}

function millisFromIso(iso) {
  if (typeof iso !== 'string' || iso === '') return null;
  const ms = Date.parse(iso);
  return Number.isFinite(ms) ? ms : null;
}

/* Expire as PasarGuard's adapter reads it: an on_hold clock is the negative
 * hold duration; anything else is epoch seconds from a number or an ISO
 * datetime, with null meaning never (Row's 0). */
function expireOf(info, status) {
  if (status === 'on_hold') {
    const hold = asCount(info.on_hold_expire_duration);
    return hold !== null && hold > 0 ? -hold : null;
  }
  if (info.expire === null || info.expire === undefined || info.expire === '') return 0;
  if (typeof info.expire === 'number') {
    return Number.isFinite(info.expire) ? Math.trunc(info.expire) : 0;
  }
  const ms = millisFromIso(info.expire);
  return ms === null ? 0 : Math.floor(ms / 1000);
}

/* IDONT page context -> Row's normalized model. */
export function island(native) {
  if (native === null || typeof native !== 'object' || Array.isArray(native)) {
    throw new Error('idont: native payload must be an object');
  }
  const info = native.user;
  if (info === null || typeof info !== 'object' || Array.isArray(info)) {
    throw new Error('idont: native.user must be an object');
  }
  const headers = native.headers || {};
  const status = info.status;
  if (!STATUSES.includes(status)) {
    throw new Error(`idont: unknown status ${JSON.stringify(status)}`);
  }

  const now = Number.isFinite(native.now) ? native.now : Date.now();

  const download = asCount(info.used_traffic) ?? 0;
  const upload = 0;
  const used = download + upload;

  const rawLimit = asCount(info.data_limit);
  const total = rawLimit === null || rawLimit <= 0 ? 0 : rawLimit;

  const enabled = status !== 'disabled';
  const lastOnline = (info.online_at === null || info.online_at === undefined)
    ? null : millisFromIso(info.online_at);
  const online = enabled && lastOnline !== null && (now - lastOnline) <= ONLINE_WINDOW_MS && now >= lastOnline;

  /* The page context never carries the subscription URL (exclude=True); an
     /info-shaped payload may carry the header, which is then authoritative
     before the (absent) model field. */
  const subUrl = asText(headers['profile-web-page-url']) || asText(info.subscription_url);

  const brand = native.brand_name === null || native.brand_name === undefined
    ? '' : String(native.brand_name).trim();
  const username = asText(info.username).trim();
  const title = brand !== '' ? brand : username;

  const admin = native.admin && typeof native.admin === 'object' ? native.admin : null;
  let supportUrl = admin ? asText(admin.support_url).trim() : asText(info.support_url).trim();
  if (SUPPORT_PLACEHOLDERS.includes(supportUrl)) supportUrl = '';

  const model = {
    enabled,
    online,
    download,
    upload,
    used,
    total,
    expire: expireOf(info, status),
    lastOnline,
    subUrl,
    subJsonUrl: '',
    subClashUrl: '',
    title,
    supportUrl,
    announce: asText(native.announce),
    jalali: false,
    links: Array.isArray(native.links) ? native.links.filter((l) => typeof l === 'string') : [],
  };

  /* The subscriber's address (`ip`) is offered by the panel and has no slot
     in the contract: it is dropped here, as on PasarGuard. */

  const known = new Set(MODEL_FIELDS.map((f) => f.key));
  for (const key of Object.keys(model)) {
    if (!known.has(key)) throw new Error(`idont: model gained an unknown field ${key}`);
  }

  return assertModel(model);
}

/* IDONT, like PasarGuard, serves its info on a path suffix: /{token}/info. */
export function livePath(pathname) {
  const base = String(pathname === null || pathname === undefined ? '' : pathname);
  return base.replace(/\/+$/, '') + '/info';
}

export const adapter = {
  id,
  emitter,
  island,
  livePath,
};
