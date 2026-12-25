/* The Ovira adapter (ovira, 1.5.0): DETECTION ONLY.
 *
 * Erfan-XRay/Ovira is a closed-source Go binary ("burrow", v2.7.0). Its
 * subscription page is compiled into the binary and themed only through its
 * own settings (subTheme, subAccent, brandName, supportUrl, ...). The binary's
 * OpenAPI document has NO route that accepts an HTML page or template, and its
 * config has NO key naming a templates directory -- there is nothing the
 * installer could honestly place or select. So the adapter:
 *   - detects Ovira (two independent signals must agree),
 *   - declares NO capability token,
 *   - answers every change verb UNAVAILABLE / NOT_APPLICABLE,
 *   - and the install command refuses an Ovira host BEFORE the first write.
 *
 * This is the contract the docs describe as "detected only / under research".
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import {
  bashRun, makePayload, oviraHost, HOST_PREAMBLE,
} from './helpers/panel-hosts.mjs';
import { availableTemplateIds } from '../tools/templates.mjs';
import { buildablePanelIds, panelStatus } from '../tools/panels.mjs';

const PAYLOAD_DIR = mkdtempSync(join(tmpdir(), 'row-ovira-payload-'));
const PAYLOAD = makePayload(PAYLOAD_DIR, { ids: availableTemplateIds() });
process.on('exit', () => rmSync(PAYLOAD_DIR, { recursive: true, force: true }));

function withHost(opts, fn) {
  const base = mkdtempSync(join(tmpdir(), 'row-ovira-'));
  try {
    const host = oviraHost(base, opts);
    const rt = join(base, 'rt');
    const run = (lines, env = {}) => bashRun([HOST_PREAMBLE, ...[].concat(lines)],
      { paths: { ...host.paths, RT_ROOT: rt, RT_BIN: join(base, 'row-template'), PAYLOAD },
        env: { ...host.env, ...env } });
    return fn({ base, host, rt, run });
  } finally {
    rmSync(base, { recursive: true, force: true });
  }
}

/* --- the registry side ------------------------------------------------------- */

test('ovira is in the closed panel set, planned, with no adapter and no page shell', () => {
  assert.equal(panelStatus('ovira'), 'planned');
  assert.equal(buildablePanelIds().includes('ovira'), false, 'no shells are built for Ovira');
});

test('the adapter is loaded (detection) and defines every frozen verb', () => {
  withHost({}, ({ run }) => {
    const r = run(['echo "impl=$(rt_panel_impl_for ovira)"', 'rc=0; rt_panel_detect ovira || rc=$?; echo "detect=$rc"']);
    assert.equal(r.code, 0, r.err);
    assert.match(r.out, /^impl=ovira$/m);
    assert.match(r.out, /^detect=0$/m, 'an Ovira host is detected');
  });
});

/* --- detection: two independent signals ------------------------------------- */

test('detection needs two independent signals among config file, unit, binary and data directory', () => {
  const cases = [
    [{}, 0, 'the full Ovira layout (config + unit + binary + data)'],
    [{ unit: false, data: false }, 0, 'config + binary'],
    [{ bin: false, data: false }, 0, 'config + unit'],
    [{ etc: false, unit: false, bin: false }, 1, 'data directory alone: FAILURE (partly installed)'],
    [{ etc: false, unit: false, data: false }, 1, 'binary alone'],
    [{ etc: false, bin: false, data: false }, 1, 'unit alone'],
    [{ unit: false, bin: false, data: false }, 1, 'config file alone'],
    [{ etc: false, unit: false, bin: false, data: false }, 3, 'nothing: NOT_APPLICABLE'],
  ];
  for (const [opts, want, label] of cases) {
    withHost(opts, ({ run }) => {
      const r = run('rc=0; rt_panel_detect ovira || rc=$?; echo "rc=$rc"');
      assert.match(r.out, new RegExp(`rc=${want}`), `${label}\n${r.err}`);
    });
  }
  /* the legacy burrow names are Ovira's too */
  withHost({ kind: 'burrow' }, ({ run }) => {
    const r = run('rc=0; rt_panel_detect ovira || rc=$?; echo "rc=$rc"');
    assert.match(r.out, /rc=0/, 'the legacy burrow names detect as Ovira');
  });
});

/* --- no capability, every change verb refuses --------------------------------- */

test('capabilities: SUCCESS with NO token', () => {
  withHost({}, ({ run }) => {
    const r = run('rt_panel_capabilities ovira; echo "rc=$?"');
    assert.equal(r.code, 0, r.err);
    assert.equal(r.out, 'rc=0', 'empty list, success');
  });
});

test('every change verb refuses on an Ovira host: UNAVAILABLE (2), uninstall NOT_APPLICABLE (3), never SUCCESS', () => {
  withHost({}, ({ run }) => {
    const r = run([
      'for v in "backup_state ovira" "install_template ovira /nonexistent/src" "verify ovira static" "verify ovira live" "restore_state ovira /nonexistent/snap" "uninstall_template ovira"; do',
      '  rc=0; rt_panel_$v >/dev/null 2>&1 || rc=$?; printf "%s=%s\\n" "$v" "$rc"',
      'done',
      'rc=0; rt_panel_refresh_page ovira /nonexistent/src >/dev/null 2>&1 || rc=$?; echo "refresh=$rc"',
      'echo "status=$(rt_panel_status ovira)"',
    ]);
    assert.equal(r.code, 0, r.err);
    assert.match(r.out, /backup_state ovira=2/);
    assert.match(r.out, /install_template ovira \/nonexistent\/src=2/);
    assert.match(r.out, /verify ovira static=2/);
    assert.match(r.out, /verify ovira live=2/);
    assert.match(r.out, /restore_state ovira \/nonexistent\/snap=2/);
    assert.match(r.out, /uninstall_template ovira=3/);
    assert.match(r.out, /refresh=2/);
    assert.match(r.out, /status=unknown/);
  });
});

test('install_template and backup_state say WHY, and touch nothing', () => {
  withHost({}, ({ run }) => {
    const r = run([
      'rc=0; rt_panel_install_template ovira /nonexistent/src 2>&1 || rc=$?; echo "install-rc=$rc"',
      'rc=0; rt_panel_backup_state ovira 2>&1 || rc=$?; echo "backup-rc=$rc"',
    ]);
    assert.match(r.out, /install-rc=2/);
    assert.match(r.out, /backup-rc=2/);
    assert.match(r.out, /cannot install a page on Ovira/);
    assert.match(r.out, /subscription page is built into (the panel|the binary)/);
  });
});

test('the transaction engine refuses an Ovira host before capturing anything', () => {
  withHost({}, ({ base, run }) => {
    const r = run(['RT_ACTIVE_PANEL=ovira; rt_layout_ensure',
      'rc=0; rt_transaction_run ovira "$PAYLOAD/template.html" 2>&1 | grep -v "^transaction:" || rc=$?; echo "txn=$rc"',
      'echo "mutated=${RT_TXN_MUTATED:-0}"']);
    assert.match(r.out, /txn=1/, `${r.out}\n${r.err}`);
    assert.match(r.out, /mutated=0/, 'nothing was mutated');
    assert.match(r.err + r.out, /no apply capability|does not declare the required capability/);
    const restarts = join(base, 'systemctl-state', 'restarts');
    assert.equal(existsSync(restarts) ? readFileSync(restarts, 'utf8').trim() : '', '', 'no unit was touched');
  });
});

/* --- the installer refuses before the first write ---------------------------- */

test('rt_cmd_install on an Ovira host refuses with the adapter preflight and writes nothing', () => {
  withHost({}, ({ base, run }) => {
    /* rt_die exits the shell: the diagnostic is on stderr, and the exit code
       is the shell's (non-zero). */
    const r = run(['export RT_ASSUME_NONINTERACTIVE=1', 'RT_PANEL=ovira',
      'rt_cmd_install "$PAYLOAD" </dev/null']);
    assert.notEqual(r.code, 0, `install must refuse\n${r.out}\n${r.err}`);
    assert.equal(existsSync(join(base, 'rt')), false, 'install root was not created');
    assert.equal(existsSync(join(base, 'row-template')), false, 'no CLI installed');
    assert.match(r.err, /Ovira detected, but Row-Template cannot install a subscription page on Ovira/);
    assert.match(r.err, /nothing was changed/);
    const restarts = join(base, 'systemctl-state', 'restarts');
    assert.equal(existsSync(restarts) ? readFileSync(restarts, 'utf8').trim() : '', '', 'the unit was never touched');
  });
});

test('the preflight itself: FAILURE with the reason on stderr, stdout stays clean', () => {
  withHost({}, ({ run }) => {
    /* 3X-UI is not on this host (the preamble stubs rt_detect_xui), so the
       preflight under test is the ovira adapter's own dispatch arm. */
    const r = run(['errf="$(dirname "$RT_ROOT")/preflight.err"',
      'rc=0; rt_panel_preflight ovira 2>"$errf" || rc=$?; echo "preflight=$rc"',
      `cat "$errf" >&2`]);
    assert.match(r.out, /preflight=1/, r.err);
    assert.equal(r.out.replace(/preflight=\d+/, '').trim(), '', 'stdout is the interactive chooser channel: nothing printed there');
    assert.match(r.err, /Ovira detected, but Row-Template cannot install a subscription page on Ovira/);
    assert.match(r.err, /Nothing was changed/);
  });
});

test('choosing a panel on a host with NO panel names all six panels in the refusal', () => {
  const base = mkdtempSync(join(tmpdir(), 'row-none-'));
  try {
    mkdirSync(join(base, 'empty-bin'));
    /* No panel shims at all: a PATH with bash/coreutils only (no systemctl,
       no docker, no sqlite3), and every adapter location pointed at an empty
       directory. */
    const empty = join(base, 'empty-bin');
    const r = bashRun([HOST_PREAMBLE, 'export PATH="$RT_TEST_BIN:$PATH"',
      'rc=0; rt_panel_choose || rc=$?; echo "rc=$rc"'],
    { paths: { RT_TEST_BIN: empty, RT_ROOT: join(base, 'rt'), RT_BIN: join(base, 'row-template') }, env: {} });
    assert.equal(r.code, 0, r.err);
    assert.match(r.out, /rc=1/);
    assert.match(r.err, /no supported panel was detected on this host/);
    for (const word of ['3x-ui', 'PasarGuard', 'Rebecca', 'ov-panel', 'IDONT PANEL', 'Ovira']) {
      assert.ok(r.err.includes(word), `the message names ${word}:\n${r.err}`);
    }
  } finally {
    rmSync(base, { recursive: true, force: true });
  }
});

test('the installer reports a half-present Ovira (one signal) as partly installed', () => {
  /* ovira.service registered, nothing else: detection says FAILURE, and
     rt_panel_report_partial names it. (Runs against the adapter directly: the
     unit is read from the fixed systemd paths, which the shim provides.) */
  withHost({ etc: false, bin: false, data: false }, ({ run }) => {
    const r = run(['rc=0; rt_panel_detect ovira || rc=$?; echo "detect=$rc"',
      'rt_panel_report_partial 2>&1 || true']);
    assert.match(r.out, /detect=1/);
    assert.match(r.out, /Ovira looks partly installed/);
  });
});
