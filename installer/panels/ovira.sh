#!/usr/bin/env bash
# ---------------------------------------------------------------------------
# installer/panels/ovira.sh -- Erfan-XRay/Ovira: DETECTION ONLY (1.5.0).
#
# WHAT OVIRA IS. A closed-source Go panel (the binary is called "burrow",
# v2.7.0) that renders its subscription page itself and themes it only through
# its own settings: subTheme (night/aurora/pop/ticket/orbit/mono), subAccent,
# brandName, supportUrl, supportLabel, channelUrl, panelAccent, subProtocols,
# defaultLocale (GET/PUT /api/settings in the binary's OpenAPI document).
#
# WHAT IT HAS NOT. There is NO page override anywhere in the binary's API:
# no route accepts an HTML page, template or CSS file (the only upload is
# PUT /api/settings/logo, a 256x256 PNG), there is NO configuration or
# environment key naming a templates directory or a custom page (the config
# struct's JSON tags were read from the binary and the OpenAPI schema), and
# its own documentation describes only Settings -> Subscription page ->
# Appearance / Shop / Protocols. "Client templates" (/api/client-templates)
# are Xray client presets, not subscription pages.
#
# SO THIS ADAPTER IS HONEST ABOUT WHAT IT IS:
#   * detect           works: two independent signals must agree (see below)
#   * capabilities     SUCCESS with NO tokens -- this build can do nothing to
#                      an Ovira subscription page, and an empty list says so
#                      better than a list of tokens nothing backs
#   * everything else  UNAVAILABLE (2). Never SUCCESS, never NOT_APPLICABLE:
#                      the panel may be there, this build simply cannot act.
#
# A row id that the transaction engine will never see as applicable: with no
# capabilities the engine refuses before any write, and the installer's
# preflight refuses an install up front with the reason.
# ---------------------------------------------------------------------------

# The capability set: EMPTY, on purpose. No token below is backed by code, and
# interface.sh's rule is that an unbacked token is worse than a missing one.
RT_PANEL_OVIRA_CAPABILITIES=""

# Locations. Overridable (tests), read at call time.
: "${RT_OVIRA_BIN:=/usr/local/bin/ovira}"
: "${RT_OVIRA_BURROW:=/usr/local/bin/burrow}"
: "${RT_OVIRA_ETC:=/etc/ovira}"
: "${RT_OVIRA_ETC_BURROW:=/etc/burrow}"
: "${RT_OVIRA_DATA:=/var/lib/ovira}"
: "${RT_OVIRA_DATA_BURROW:=/var/lib/burrow}"
: "${RT_OVIRA_UNIT:=ovira.service}"
: "${RT_OVIRA_UNIT_BURROW:=burrow.service}"

rt_panel_ovira_unit_ok() {
  # 0 when an ovira/burrow systemd unit is registered. No `grep -q` on a pipe
  # (pipefail + grep -q SIGPIPEs systemctl; see rt_detect_xui).
  command -v systemctl >/dev/null 2>&1 || return 1
  systemctl list-unit-files 2>/dev/null \
    | LC_ALL=C grep -E "^(${RT_OVIRA_UNIT//./\\.}|${RT_OVIRA_UNIT_BURROW//./\\.})[[:space:]]" >/dev/null 2>&1
}

rt_panel_ovira_etc_ok() {
  [ -f "$RT_OVIRA_ETC/config.json" ] || [ -f "$RT_OVIRA_ETC_BURROW/config.json" ]
}

rt_panel_ovira_bin_ok() {
  local b found=1
  for b in "$RT_OVIRA_BIN" "$RT_OVIRA_BURROW"; do
    if [ -f "$b" ] && [ -x "$b" ] && [ ! -d "$b" ] \
       && LC_ALL=C grep -aq 'ovira\|burrow' "$b" 2>/dev/null; then
      found=0; break
    fi
  done
  return "$found"
}

rt_panel_ovira_data_ok() {
  [ -d "$RT_OVIRA_DATA" ] || [ -d "$RT_OVIRA_DATA_BURROW" ]
}

# --- the frozen verbs --------------------------------------------------------------

rt_panel_ovira_detect() {
  # READ-ONLY. Two independent signals must agree (interface.sh):
  #   A  the config file (/etc/ovira/config.json or /etc/burrow/config.json)
  #   B  a systemd unit (ovira.service or burrow.service)
  #   C  the panel binary (/usr/local/bin/ovira or /usr/local/bin/burrow)
  #   D  the data directory (/var/lib/ovira or /var/lib/burrow)
  local signals=0
  rt_panel_ovira_etc_ok && signals=$((signals + 1))
  rt_panel_ovira_unit_ok && signals=$((signals + 1))
  rt_panel_ovira_bin_ok && signals=$((signals + 1))
  rt_panel_ovira_data_ok && signals=$((signals + 1))
  if [ "$signals" -ge 2 ]; then return "$RT_PANEL_OK"; fi
  if [ "$signals" -eq 1 ]; then return "$RT_PANEL_FAIL"; fi
  return "$RT_PANEL_NOT_APPLICABLE"
}

rt_panel_ovira_capabilities() {
  # No tokens: see the file header. Success with an empty list.
  local t
  for t in $RT_PANEL_OVIRA_CAPABILITIES; do printf '%s\n' "$t"; done
  return "$RT_PANEL_OK"
}

rt_panel_ovira_backup_state() {
  # Nothing this build can place or change on Ovira, so there is no state to
  # stage. UNAVAILABLE is the honest answer (the engine refuses before here).
  rt_err "panel ovira: Row-Template cannot install a page on Ovira (its subscription page is built into the panel and cannot be replaced)"
  return "$RT_PANEL_UNAVAILABLE"
}

rt_panel_ovira_install_template() {
  rt_err "panel ovira: Row-Template cannot install a page on Ovira; its subscription page is built into the binary and themed only through Ovira's own settings"
  return "$RT_PANEL_UNAVAILABLE"
}

rt_panel_ovira_verify() {
  # Nothing was ever placed on Ovira, so there is nothing this build can
  # verify: UNAVAILABLE in both modes (interface.sh: 2 = cannot be performed
  # in this environment, not a failure).
  return "$RT_PANEL_UNAVAILABLE"
}

rt_panel_ovira_restore_state() {
  return "$RT_PANEL_UNAVAILABLE"
}

rt_panel_ovira_uninstall_template() {
  # Nothing of ours can be on the panel.
  return "$RT_PANEL_NOT_APPLICABLE"
}

# --- outside the transaction: refresh and status ----------------------------

rt_panel_ovira_refresh() {
  return "$RT_PANEL_UNAVAILABLE"
}

rt_panel_ovira_status() {
  printf 'unknown'
  return 0
}

rt_panel_ovira_preflight() {
  # Called through rt_panel_preflight (installer/panels/index.sh) by
  # rt_cmd_install and rt_panel_activate BEFORE anything is written: 1 = no.
  # rt_err goes to stderr: stdout is the interactive chooser's channel.
  rt_err "Ovira detected, but Row-Template cannot install a subscription page on Ovira."
  rt_err "Ovira's subscription page is built into the panel; set its look in Ovira's own dashboard (Settings -> Subscription page: theme, accent, brand name, support link). Nothing was changed."
  return "$RT_PANEL_FAIL"
}
