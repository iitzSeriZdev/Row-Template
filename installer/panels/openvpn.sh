#!/usr/bin/env bash
# ---------------------------------------------------------------------------
# installer/panels/openvpn.sh -- the ov-panel (primeZdev/ov-panel) adapter
# (1.5.0).
#
# Sourced by installer/panels/index.sh and reached only through the seven
# public rt_panel_* verbs of installer/panels/interface.sh; the transaction
# engine never calls in here by name.
#
# WHAT ov-panel ACTIVATION ACTUALLY IS (read from the panel's own source):
#
#   * install.sh installs to /opt/ov-panel (override APP_DIR) and uv-syncs the
#     Python environment. installer.py writes
#       /etc/systemd/system/ov-panel.service
#         [Service] WorkingDirectory=/opt/ov-panel
#                   ExecStart=/root/.local/bin/uv run main.py
#                   User=root, Restart=always
#       systemctl enable ov-panel; systemctl start ov-panel
#     so a stock ov-panel is a systemd service. main.py runs
#       uvicorn.run("backend.app:api", reload=True)
#     -- a single worker whose reloader watches the tree, but a template file
#     change is picked up by Jinja2 on the next request anyway.
#   * backend/routers/sub.py serves GET /<SUBSCRIPTION_PATH>/<uuid> with
#       templates = Jinja2Templates(directory="frontend/templates")
#       templates.TemplateResponse("subscription.html", {...})
#     -- ONE template in that directory, chosen by a hard-coded filename.
#     The page context is { request, name, expiry_date, total, used,
#     is_active, ovpn_download_links }.
#   * There is NO settings key, NO environment variable and NO API route that
#     selects a page or a templates directory (checked in backend/config.py,
#     backend/db/models.py and the whole backend/ tree).
#
# So activation is exactly one thing:
#
#   1. REPLACE /opt/ov-panel/frontend/templates/subscription.html with the
#      generated Row-Template shell -- atomically, after saving the panel's
#      original template BYTES so rollback and uninstall can put them back.
#      The saved original goes to $RT_OV_SAVED (under the install root, never
#      in the panel tree; mode 644 -- it is the panel's public template). A
#      restore only writes it back when the original's recorded SHA-256 still
#      matches and the page in place is still ours (or still the original), so
#      a file the operator changed later is not clobbered.
#   2. RESTART ov-panel.service (if it is active) so the panel re-reads the
#      page; a stopped unit is left stopped.
#
# A page that is already Row-Template's is replaced in place; a page that is
# neither the panel's saved original nor Row-Template's is never overwritten.
#
# THE HONEST LIMITS (documented here and in docs/):
#   * No live refresh: ov-panel has no /info endpoint, so live_verify is not
#     claimed and the page is rendered once per request.
#   * No branding read: the users/admins tables carry no profile title or
#     support URL.
#   * ov-panel's "OVPN only" page: the panel hands absolute .ovpn download
#     URLs via ovpn_download_links; the Row runtime does not yet render a
#     download list for them (see tools/adapters/openvpn.mjs).
# ---------------------------------------------------------------------------

# The capability set, LC_ALL=C order, every token backed by code below.
# No live_verify (no /info endpoint), no api_activation/db_activation/env_
# activation (none exist for the page), no per_admin_override, no
# selection_write/selection_read (the filename is fixed, there is nothing to
# select). file_placement IS the activation; service_control restarts the unit.
RT_PANEL_OPENVPN_CAPABILITIES="file_placement service_control static_verify"

# Locations. Overridable (tests, a non-default install), never derived from
# panel output. Read at call time, so a test may set them after sourcing.
: "${RT_OV_APP_DIR:=/opt/ov-panel}"
: "${RT_OV_DATA_DIR:=/var/lib/ov-panel}"
: "${RT_OV_UNIT:=ov-panel.service}"
: "${RT_OV_CLI:=/usr/local/bin/ov-panel}"
: "${RT_OV_SAVED:=}"   # empty => derived in rt_panel_openvpn_saved (RT_ROOT may move later)

RT_OV_PAGE_REL="frontend/templates/subscription.html"
RT_OV_PRELUDE="Row-Template -> ov-panel page context"

# The page path is derived at CALL time from RT_OV_APP_DIR (never fixed at
# source time): the app directory may be relocated after this file is sourced
# (tests, a --app-dir run, a non-default install). Every function below uses
# $(rt_panel_openvpn_page).
rt_panel_openvpn_page() {
  printf '%s' "$RT_OV_APP_DIR/frontend/templates/subscription.html"
}

# --- the panel's own pieces ---------------------------------------------------

rt_panel_openvpn_unit_ok() {
  # 0 when an ov-panel systemd unit is registered. No `grep -q` on a pipe
  # (pipefail + grep -q SIGPIPEs systemctl; see rt_detect_xui).
  command -v systemctl >/dev/null 2>&1 || return 1
  systemctl list-unit-files 2>/dev/null | LC_ALL=C grep "^${RT_OV_UNIT//./\\.}[[:space:]]" >/dev/null 2>&1
}

rt_panel_openvpn_original_sha() {
  # echo the SHA-256 of the page as it was BEFORE Row-Template replaced it.
  # "panel" -> the page itself; "row-template" -> the saved original (the page
  # is ours now); "absent" -> nothing (exit 1). 1 on any unreadable state.
  # Read-only: this is what a re-capture after a completed activation records,
  # so a later restore compares the current page against the ORIGINAL, not
  # against the copy of our page it would otherwise save as "the original".
  local st
  st="$(rt_panel_openvpn_page_state)" || return 1
  case "$st" in
    panel) printf '%s' "$(rt_sha256 "$(rt_panel_openvpn_page)" 2>/dev/null || true)" ;;
    row-template) printf '%s' "$(rt_sha256 "$(rt_panel_openvpn_saved)" 2>/dev/null || true)" ;;
    *) return 1 ;;
  esac
}

rt_panel_openvpn_page_state() {
  # echo the page's present state: "row-template" (ours), "panel" (a regular
  # file that is not ours), "absent" (nothing there). 1 when the path is a
  # directory or a symlink or an unreadable parent -- never a guess.
  [ -L "$RT_OV_APP_DIR/frontend/templates" ] && return 1
  [ -L "$RT_OV_APP_DIR/frontend/templates/subscription.html" ] && return 1
  if [ ! -d "$RT_OV_APP_DIR/frontend/templates" ]; then printf 'unavailable'; return 0; fi
  if rt_panel_openvpn_is_ours "$(rt_panel_openvpn_page)"; then printf 'row-template'; return 0; fi
  if [ -f "$(rt_panel_openvpn_page)" ]; then printf 'panel'; return 0; fi
  if [ -e "$(rt_panel_openvpn_page)" ]; then return 1; fi
  printf 'absent'
}

rt_panel_openvpn_app_ok() {
  # 0 when APP_DIR looks like an ov-panel install: main.py naming
  # backend.app:api (the module the unit's ExecStart runs).
  [ -f "$RT_OV_APP_DIR/main.py" ] && [ ! -L "$RT_OV_APP_DIR/main.py" ] \
    && LC_ALL=C grep -q 'backend\.app[: ]\?api' "$RT_OV_APP_DIR/main.py" 2>/dev/null
}

rt_panel_openvpn_running() {
  command -v systemctl >/dev/null 2>&1 || return 1
  systemctl is-active --quiet "$RT_OV_UNIT" 2>/dev/null
}

rt_panel_openvpn_apply() {
  # Make the replaced page take effect. Only when the unit is running: a
  # stopped panel picks the file up when its operator starts it.
  #
  # CASE $2:
  #   forward (default)  a restart that fails is a FAILURE (1): the caller
  #                      (install_template, the transaction) reports it.
  #   restore            a restart after a ROLLBACK that fails is a WARNING,
  #                      not a failure: the file has already been put back, and
  #                      a transaction whose rollback reports failure would
  #                      leave the state machine in rollback-failed although
  #                      the panel's state WAS restored -- and would stop
  #                      further recovery. The caller's "restore confirmed"
  #                      check (the record re-captured and compared against the
  #                      snapshot) is the evidence of what landed, not the
  #                      restart. A stopped unit is never started.
  local mode="${1:-forward}"
  rt_panel_openvpn_running || return 0
  if ! command -v systemctl >/dev/null 2>&1; then
    rt_warn "ov-panel's page is in place, but systemctl is not available to restart ${RT_OV_UNIT}; restart it by hand."
    return 0
  fi
  rt_info "Restarting ov-panel to serve the Row-Template page..." >&2
  if systemctl restart "$RT_OV_UNIT" >/dev/null 2>&1; then return 0; fi
  if [ "$mode" = "restore" ]; then
    rt_warn "ov-panel's page was restored, but ${RT_OV_UNIT} could not be restarted; restart it by hand."
    return 0
  fi
  return 1
}

# --- ownership and validation --------------------------------------------------

rt_panel_openvpn_is_ours() {
  # 0 when FILE is a page Row-Template generated for ov-panel: our structural
  # markers AND our prelude. Ownership is proven, never assumed.
  local f="$1"
  [ -f "$f" ] && [ ! -L "$f" ] || return 1
  LC_ALL=C grep -Fq '/* row:branding */' "$f" 2>/dev/null || return 1
  LC_ALL=C grep -Fq "$RT_OV_PRELUDE" "$f" 2>/dev/null || return 1
  return 0
}

rt_panel_openvpn_shell_ok() {
  # 0 when FILE is an ov-panel shell this release can serve safely: valid, with
  # the context prelude and the autoescape block.
  local f="$1"
  if [ "${RT_SKIP_VALIDATE:-}" != 1 ]; then rt_validate_template "$f" >/dev/null 2>&1 || return 1; fi
  LC_ALL=C grep -Fq "$RT_OV_PRELUDE" "$f" 2>/dev/null || return 1
  LC_ALL=C grep -Fq '{%- autoescape true -%}' "$f" 2>/dev/null || return 1
  LC_ALL=C grep -Fq '{%- endautoescape %}' "$f" 2>/dev/null || return 1
  return 0
}

rt_panel_openvpn_saved() {
  # echo the path the panel's original subscription.html is saved at. Inside
  # RT_ROOT when the install root is known, else /var/lib/row-template/saved.
  printf '%s' "${RT_OV_SAVED:-${RT_ROOT:-/var/lib/row-template}/saved/ov-panel-subscription.html}"
}

rt_panel_openvpn_save_original() {
  # Save the panel's current subscription.html to the saved path (atomic,
  # mode 644). Write-once: an existing saved original is KEPT, never replaced
  # by a later capture. Returns 0 saved (or already saved), 1 failure,
  # 3 nothing to save (no file there).
  local dest tmp
  [ -f "$(rt_panel_openvpn_page)" ] && [ ! -L "$(rt_panel_openvpn_page)" ] || return 3
  dest="$(rt_panel_openvpn_saved)"
  [ -f "$dest" ] && [ ! -L "$dest" ] && return 0
  mkdir -p "$(dirname "$dest")" || return 1
  tmp="$(mktemp "$(dirname "$dest")/.orig.XXXXXX")" || return 1
  cp -- "$(rt_panel_openvpn_page)" "$tmp" && chmod 644 "$tmp" && mv -f "$tmp" "$dest" || { rm -f "$tmp"; return 1; }
  return 0
}

# --- the frozen verbs --------------------------------------------------------------

rt_panel_openvpn_detect() {
  # READ-ONLY. Two independent signals must agree (interface.sh):
  #   A  the app directory: main.py naming backend.app:api
  #   B  an ov-panel systemd unit
  #   C  the data directory with ov-panel.db
  #   D  the ov-panel management CLI
  local signals=0
  rt_panel_openvpn_app_ok && signals=$((signals + 1))
  rt_panel_openvpn_unit_ok && signals=$((signals + 1))
  { [ -f "$RT_OV_DATA_DIR/ov-panel.db" ] || [ -f "$RT_OV_APP_DIR/data/ov-panel.db" ]; } && signals=$((signals + 1))
  { [ -x "$RT_OV_CLI" ] && [ ! -d "$RT_OV_CLI" ] && LC_ALL=C grep -q 'ov-panel' "$RT_OV_CLI" 2>/dev/null; } \
    && signals=$((signals + 1))
  if [ "$signals" -ge 2 ]; then return "$RT_PANEL_OK"; fi
  if [ "$signals" -eq 1 ]; then return "$RT_PANEL_FAIL"; fi
  return "$RT_PANEL_NOT_APPLICABLE"
}

rt_panel_openvpn_capabilities() {
  local t
  for t in $RT_PANEL_OPENVPN_CAPABILITIES; do printf '%s\n' "$t"; done
  return "$RT_PANEL_OK"
}

rt_panel_openvpn_backup_state() {
  # Stage the pre-change state through the P2 writer:
  #   selection  the state word the P2 grammar accepts: "absent" when there is
  #              no page, "present" whenever there is one; the ADAPTER's own
  #              state is carried in aux as  state=panel|row-template|absent
  #   value      when present: "panel" (the panel's own template) or
  #              "row-template" (our page is already in place)
  #   meta       mechanism=env (the P2 vocabulary's name for a configuration-
  #              file change; there is no "file" token), was_running
  #   files      the relative page path, always (this change writes it)
  #   aux        state, orig_sha=<sha256 of the ORIGINAL page bytes>,
  #              orig_path=<saved-original path>
  #
  # NO FILE BYTES GO INTO A SNAPSHOT. The panel's original template is saved
  # beside the install root (orig_path, mode 644) the first time it is seen,
  # and a capture taken while it already exists keeps it: a re-capture after
  # a completed activation (was_running, rollback confirmation) sees OUR page
  # and must not overwrite the saved original with it.
  local panel="$1" state="" value="" was_running=0 orig_sha="" saved
  [ -d "$RT_OV_APP_DIR" ] || return "$RT_PANEL_NOT_APPLICABLE"
  state="$(rt_panel_openvpn_page_state)" || { rt_err "panel openvpn: the page path is not a regular file"; return "$RT_PANEL_FAIL"; }
  [ "$state" != "unavailable" ] || return "$RT_PANEL_UNAVAILABLE"
  saved="$(rt_panel_openvpn_saved)"
  rt_panel_openvpn_running && was_running=1

  case "$state" in
    panel)
      value="panel"
      # The original is saved the FIRST time it is seen and never replaced:
      # a later capture that sees a page which is neither ours nor the saved
      # original (an operator's edit, or a panel upgrade's new template) keeps
      # the saved copy -- restore_state then refuses to overwrite that page.
      rt_panel_openvpn_save_original || return "$RT_PANEL_FAIL"
      orig_sha="$(rt_sha256 "$saved" 2>/dev/null || true)"
      [ -n "$orig_sha" ] || orig_sha="$(rt_sha256 "$(rt_panel_openvpn_page)" 2>/dev/null || true)" ;;
    row-template)
      value="row-template"
      orig_sha="$(rt_sha256 "$saved" 2>/dev/null || true)" ;;
    *)
      value="" ;;
  esac

  rt_backup_panel_write "$RT_PANEL_STAGE" "$panel" \
    "$([ "$state" = absent ] && printf 'absent' || printf 'present')" "$value" env "$was_running" "$RT_OV_PAGE_REL" \
    || return "$RT_PANEL_FAIL"
  rt_backup_panel_aux_set "$RT_PANEL_STAGE" "$panel" state "$state" || return "$RT_PANEL_FAIL"
  rt_backup_panel_aux_set "$RT_PANEL_STAGE" "$panel" orig_sha "$orig_sha" || return "$RT_PANEL_FAIL"
  rt_backup_panel_aux_set "$RT_PANEL_STAGE" "$panel" orig_path "$saved" || return "$RT_PANEL_FAIL"
  return "$RT_PANEL_OK"
}

rt_panel_openvpn_install_template() {
  # Replace the panel's subscription.html with SOURCE, atomically. Refuses a
  # page that is neither ours nor the panel's saved original. Idempotent: an
  # already-ours page is replaced in place and the unit is restarted only when
  # the bytes changed.
  local panel="$1" src="$2" tmp saved want_before good=0
  [ -n "$src" ] || { rt_err "panel openvpn: SOURCE is required"; return "$RT_PANEL_FAIL"; }
  [ -L "$src" ] && { rt_err "panel openvpn: refusing a symlinked SOURCE"; return "$RT_PANEL_FAIL"; }
  [ -f "$src" ] || { rt_err "panel openvpn: SOURCE is not a regular file: $src"; return "$RT_PANEL_FAIL"; }
  rt_is_within "$RT_ROOT" "$src" || { rt_err "panel openvpn: SOURCE is outside $RT_ROOT"; return "$RT_PANEL_FAIL"; }
  rt_panel_openvpn_shell_ok "$src" || {
    rt_err "panel openvpn: SOURCE is not an ov-panel page this release can serve"; return "$RT_PANEL_FAIL"; }
  [ -d "$RT_OV_APP_DIR/frontend/templates" ] || return "$RT_PANEL_UNAVAILABLE"
  [ -L "$RT_OV_APP_DIR" ] || [ -L "$RT_OV_APP_DIR/frontend" ] || [ -L "$RT_OV_APP_DIR/frontend/templates" ] \
    && { rt_err "panel openvpn: the panel directory is a symlink"; return "$RT_PANEL_FAIL"; }

  saved="$(rt_panel_openvpn_saved)"
  want_before=""
  [ -f "$(rt_panel_openvpn_page)" ] && want_before="$(rt_sha256 "$(rt_panel_openvpn_page)" 2>/dev/null || true)"

  if [ -e "$(rt_panel_openvpn_page)" ] || [ -L "$(rt_panel_openvpn_page)" ]; then
    if rt_panel_openvpn_is_ours "$(rt_panel_openvpn_page)"; then
      good=1
    elif [ -f "$saved" ] && [ ! -L "$saved" ] \
         && [ "$(rt_sha256 "$saved" 2>/dev/null || true)" = "$(rt_sha256 "$(rt_panel_openvpn_page)" 2>/dev/null || true)" ]; then
      # the panel's own template, byte-identical to the original we saved
      good=1
    fi
    [ "$good" -eq 1 ] || {
      rt_err "panel openvpn: $(rt_panel_openvpn_page) exists and is not Row-Template's; it was left untouched"; return "$RT_PANEL_FAIL"; }
  fi

  tmp="$(mktemp "$RT_OV_APP_DIR/frontend/templates/.subscription.XXXXXX")" || return "$RT_PANEL_FAIL"
  cp -- "$src" "$tmp" && chmod 644 "$tmp" && mv -f "$tmp" "$(rt_panel_openvpn_page)" || { rm -f "$tmp"; return "$RT_PANEL_FAIL"; }

  if [ "$(rt_sha256 "$src" 2>/dev/null || true)" != "$want_before" ]; then
    rt_panel_openvpn_apply || { rt_err "panel openvpn: the panel could not be restarted"; return "$RT_PANEL_FAIL"; }
  fi
  return "$RT_PANEL_OK"
}

rt_panel_openvpn_verify() {
  # static: the canonical shell, the generated page, the placed copy and its
  #         ownership agree. live: UNAVAILABLE -- ov-panel has no endpoint
  #         that reports the page it serves.
  local panel="$1" mode="$2" want
  case "$mode" in
    static) : ;;
    live)   return "$RT_PANEL_UNAVAILABLE" ;;
    *) rt_err "panel openvpn: unknown verification mode '$mode'"; return "$RT_PANEL_FAIL" ;;
  esac
  [ -f "$RT_DIST" ] || { rt_err "panel openvpn: the artifact is missing: $RT_DIST"; return "$RT_PANEL_FAIL"; }
  rt_panel_openvpn_shell_ok "$RT_DIST" \
    || { rt_err "panel openvpn: the artifact is not a valid ov-panel page"; return "$RT_PANEL_FAIL"; }
  if [ -f "$RT_DIST_SUM" ]; then
    want="$(LC_ALL=C awk '{print $1; exit}' "$RT_DIST_SUM" 2>/dev/null || true)"
    rt_verify_sha256 "$RT_DIST" "$want" >/dev/null 2>&1 \
      || { rt_err "panel openvpn: the artifact does not match its recorded checksum"; return "$RT_PANEL_FAIL"; }
  fi
  rt_validate_template "$RT_LIVE" >/dev/null 2>&1 \
    || { rt_err "panel openvpn: the generated page is missing or invalid: $RT_LIVE"; return "$RT_PANEL_FAIL"; }
  rt_panel_openvpn_is_ours "$(rt_panel_openvpn_page)" \
    || { rt_err "panel openvpn: the page is not in place: $(rt_panel_openvpn_page)"; return "$RT_PANEL_FAIL"; }
  [ "$(rt_sha256 "$(rt_panel_openvpn_page)" 2>/dev/null || true)" = "$(rt_sha256 "$RT_LIVE" 2>/dev/null || true)" ] \
    || { rt_err "panel openvpn: the placed page differs from the generated one"; return "$RT_PANEL_FAIL"; }
  return "$RT_PANEL_OK"
}

rt_panel_openvpn_restore_state() {
  # rt_panel_openvpn_restore_state PANEL SNAPSHOT
  #
  # Put subscription.html back the way the record says it was, then CHECK:
  #   panel         write the saved original back -- only when the saved copy
  #                 still matches orig_sha AND the page is either ours or still
  #                 the original (a page changed after activation is refused);
  #                 the restored file must hash to orig_sha
  #   row-template  our page was already in place: it must still be ours
  #   absent        there was no page: remove ours, touch nothing else
  # Restart the unit when it was running. 0 only when every check passed.
  local panel="$1" snap="$2" st wt mech was_running files f orig_sha saved cur
  st="$(rt_backup_panel_state "$snap" "$panel")" || { rt_err "panel openvpn: malformed selection.state"; return "$RT_PANEL_FAIL"; }
  case "$st" in absent|present) : ;; *) return "$RT_PANEL_FAIL" ;; esac
  wt="$(rt_backup_panel_selection "$snap" "$panel" 2>/dev/null || true)"
  rt_backup_panel_meta_check "$snap" "$panel" || { rt_err "panel openvpn: malformed panel meta"; return "$RT_PANEL_FAIL"; }
  mech="$(rt_manifest_get mechanism "$snap/panels/$panel/meta")"
  [ "$mech" = "env" ] || { rt_err "panel openvpn: mechanism is '$mech', expected 'env'"; return "$RT_PANEL_FAIL"; }
  was_running="$(rt_manifest_get was_running "$snap/panels/$panel/meta")"
  files="$(rt_backup_panel_files "$snap" "$panel")" || { rt_err "panel openvpn: malformed files record"; return "$RT_PANEL_FAIL"; }
  for f in $files; do
    [ "$f" = "$RT_OV_PAGE_REL" ] || { rt_err "panel openvpn: refusing to restore: the record lists a file this adapter never places: $f"; return "$RT_PANEL_FAIL"; }
  done
  orig_sha="$(rt_backup_panel_aux "$snap" "$panel" orig_sha)" || return "$RT_PANEL_FAIL"
  saved="$(rt_backup_panel_aux "$snap" "$panel" orig_path)" || return "$RT_PANEL_FAIL"
  # the state word: from the aux record (P2 reader above); a record without it
  # (absent) has nothing to put back.
  case "$wt" in panel|row-template) : ;; '') case "$st" in absent) wt="absent" ;; *) rt_err "panel openvpn: the record names no page state"; return "$RT_PANEL_FAIL" ;; esac ;; *) rt_err "panel openvpn: malformed page state '$wt'"; return "$RT_PANEL_FAIL" ;; esac

  [ -d "$RT_OV_APP_DIR/frontend/templates" ] && [ ! -L "$RT_OV_APP_DIR/frontend/templates" ] \
    || { rt_err "panel openvpn: the panel templates directory is missing"; return "$RT_PANEL_UNAVAILABLE"; }

  case "$wt" in
    panel)
      [ -n "$orig_sha" ] || { rt_err "panel openvpn: the record has no original checksum"; return "$RT_PANEL_FAIL"; }
      [ -f "$saved" ] && [ ! -L "$saved" ] || { rt_err "panel openvpn: the saved original template is missing: $saved"; return "$RT_PANEL_FAIL"; }
      [ "$(rt_sha256 "$saved" 2>/dev/null || true)" = "$orig_sha" ] \
        || { rt_err "panel openvpn: the saved original template does not match its recorded checksum"; return "$RT_PANEL_FAIL"; }
      if [ -e "$(rt_panel_openvpn_page)" ] || [ -L "$(rt_panel_openvpn_page)" ]; then
        if ! rt_panel_openvpn_is_ours "$(rt_panel_openvpn_page)" \
           && [ "$(rt_sha256 "$(rt_panel_openvpn_page)" 2>/dev/null || true)" != "$orig_sha" ]; then
          rt_err "panel openvpn: $(rt_panel_openvpn_page) was changed after activation; refusing to overwrite it during rollback"
          return "$RT_PANEL_FAIL"
        fi
      fi
      cp -- "$saved" "$RT_OV_APP_DIR/frontend/templates/.subscription.restore.$$" \
        && chmod 644 "$RT_OV_APP_DIR/frontend/templates/.subscription.restore.$$" \
        && mv -f "$RT_OV_APP_DIR/frontend/templates/.subscription.restore.$$" "$(rt_panel_openvpn_page)" \
        || { rm -f "$RT_OV_APP_DIR/frontend/templates/.subscription.restore.$$"; return "$RT_PANEL_FAIL"; }
      [ "$(rt_sha256 "$(rt_panel_openvpn_page)" 2>/dev/null || true)" = "$orig_sha" ] || {
        rt_err "panel openvpn: after restoring, the page is not the recorded original"; return "$RT_PANEL_FAIL"; }
      ;;
    row-template)
      # the page was already Row-Template's before the change: nothing to undo
      rt_panel_openvpn_is_ours "$(rt_panel_openvpn_page)" || {
        rt_err "panel openvpn: the page was Row-Template's before the change and is not now"; return "$RT_PANEL_FAIL"; } ;;
    absent)
      if [ -e "$(rt_panel_openvpn_page)" ] || [ -L "$(rt_panel_openvpn_page)" ]; then
        if rt_panel_openvpn_is_ours "$(rt_panel_openvpn_page)"; then
          rm -f -- "$(rt_panel_openvpn_page)" || return "$RT_PANEL_FAIL"
        else
          rt_err "panel openvpn: $(rt_panel_openvpn_page) is not Row-Template's; refusing to remove it during rollback"
          return "$RT_PANEL_FAIL"
        fi
      fi ;;
  esac
  if [ "$was_running" = "1" ]; then
    rt_panel_openvpn_apply restore || return "$RT_PANEL_FAIL"
  fi
  return "$RT_PANEL_OK"
}

rt_panel_openvpn_uninstall_template() {
  # Put the panel's original template back from the saved copy, or remove our
  # page when there is none saved; restart if running. NOT_APPLICABLE when our
  # page is not in place.
  local saved="" removed=0
  if [ -d "$RT_OV_APP_DIR/frontend/templates" ] && rt_panel_openvpn_is_ours "$(rt_panel_openvpn_page)"; then
    removed=1
  fi
  [ "$removed" -eq 1 ] || return "$RT_PANEL_NOT_APPLICABLE"
  saved="$(rt_panel_openvpn_saved)"
  if [ -f "$saved" ] && [ ! -L "$saved" ]; then
    cp -- "$saved" "$RT_OV_APP_DIR/frontend/templates/.subscription.uninstall.$$" \
      && chmod 644 "$RT_OV_APP_DIR/frontend/templates/.subscription.uninstall.$$" \
      && mv -f "$RT_OV_APP_DIR/frontend/templates/.subscription.uninstall.$$" "$(rt_panel_openvpn_page)" \
      || { rm -f "$RT_OV_APP_DIR/frontend/templates/.subscription.uninstall.$$"; return "$RT_PANEL_FAIL"; }
    rm -f -- "$saved" 2>/dev/null || true
  else
    rm -f -- "$(rt_panel_openvpn_page)" || return "$RT_PANEL_FAIL"
  fi
  rt_panel_openvpn_apply restore || { rt_err "panel openvpn: the panel could not be restarted"; return "$RT_PANEL_FAIL"; }
  return "$RT_PANEL_OK"
}

# --- outside the transaction: refresh and status ----------------------------

rt_panel_openvpn_refresh() {
  # rt_panel_openvpn_refresh SOURCE [place]
  # 0 page replaced | 3 no page of ours is placed (and `place` not given) |
  # 2 unavailable | 1 failure
  local src="$1" place="${2:-}"
  [ -d "$RT_OV_APP_DIR/frontend/templates" ] || return "$RT_PANEL_UNAVAILABLE"
  rt_panel_openvpn_shell_ok "$src" || return "$RT_PANEL_FAIL"
  if [ -z "$place" ] && ! rt_panel_openvpn_is_ours "$(rt_panel_openvpn_page)"; then
    return "$RT_PANEL_NOT_APPLICABLE"
  fi
  if [ -z "$place" ]; then
    local tmp
    tmp="$(mktemp "$RT_OV_APP_DIR/frontend/templates/.subscription.XXXXXX")" || return "$RT_PANEL_FAIL"
    cp -- "$src" "$tmp" && chmod 644 "$tmp" && mv -f "$tmp" "$(rt_panel_openvpn_page)" || { rm -f "$tmp"; return "$RT_PANEL_FAIL"; }
    return "$RT_PANEL_OK"
  fi
  rt_panel_openvpn_install_template "$(rt_panel_current)" "$src" || return "$RT_PANEL_FAIL"
  return "$RT_PANEL_OK"
}

rt_panel_openvpn_status() {
  # active | inactive | unknown. The filename is fixed (there is no selection
  # to read), so "active" is exactly "the page in place is Row-Template's".
  local st
  if [ ! -d "$RT_OV_APP_DIR/frontend/templates" ]; then printf 'unknown'; return 0; fi
  st="$(rt_panel_openvpn_page_state 2>/dev/null)" || { printf 'unknown'; return 0; }
  if [ "$st" = "row-template" ]; then printf 'active'; else printf 'inactive'; fi
}
