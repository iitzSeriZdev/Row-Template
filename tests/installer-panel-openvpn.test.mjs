/* The ov-panel adapter (openvpn, 1.5.0) and the installer flows that drive it.
 *
 * Every case runs the SHIPPING code -- installer/panels/openvpn.sh behind the
 * frozen interface, the transaction engine, the library -- against a fake host
 * laid out like ov-panel's official installer (tests/helpers/panel-hosts.mjs):
 * /opt/ov-panel with main.py running backend.app:api, ONE Jinja2 page at
 * frontend/templates/subscription.html, an ov-panel.service unit, the
 * ov-panel CLI. Only `systemctl` is doubled, by a state directory.
 *
 * ov-panel has NO template setting: activation is REPLACING subscription.html
 * (the original saved beside the install root, at $RT_ROOT/saved/ov-panel-
 * subscription.html) and restarting the unit when it was running. What is
 * proven, in order: detection needs two signals; the capability set is exactly
 * file_placement service_control static_verify; activation replaces the one
 * file byte for byte, saves the original and restarts once; a page that is
 * neither the saved original nor Row-Template's is never overwritten; the
 * rollback restores the original byte for byte while a page the operator
 * changed afterwards is refused; the saved original is never overwritten by a
 * re-capture; a missing page is created and removed again on rollback; verify
 * static fails a tampered page and live is UNAVAILABLE; refresh only touches
 * a page of ours; the full install -> verify -> rebrand -> design switch ->
 * rollback -> uninstall life cycle works offline.
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync, mkdirSync, readdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import {
  bashRun, makePayload, openvpnHost, HOST_PREAMBLE, sha256, OV_ORIGINAL, netAttempts,
} from './helpers/panel-hosts.mjs';
import { availableTemplateIds } from '../tools/templates.mjs';

/* A COMPLETE payload -- every design the release registry names, built ONCE
   and shared by every host in this file. */
const PAYLOAD_DIR = mkdtempSync(join(tmpdir(), 'row-ov-payload-'));
const PAYLOAD = makePayload(PAYLOAD_DIR, { ids: availableTemplateIds() });
process.on('exit', () => rmSync(PAYLOAD_DIR, { recursive: true, force: true }));

/* A Row-Template install on an ov-panel host, up to a generated page -- the
   state a transaction starts from. */
const SETUP = [
  'RT_ACTIVE_PANEL=openvpn',
  'rt_layout_ensure',
  'rt_repair_template_store "$PAYLOAD" >/dev/null || [ $? -eq 2 ]',
  'rt_set_dist "$RT_TEMPLATE_STORE/row/template.html"',
  'rt_config_write "Test VPN" "" "" ""',
  'rt_activate',
].join('\n');

/* The one transaction every test runs: the generated page placed by the engine. */
const TXN = 'rc=0; rt_transaction_run openvpn "$RT_LIVE" || rc=$?; echo "rc=$rc"';

function withHost(opts, fn) {
  const base = mkdtempSync(join(tmpdir(), 'row-ov-'));
  try {
    const host = openvpnHost(base, opts);
    const rt = join(base, 'rt');
    const run = (lines, env = {}) => bashRun([HOST_PREAMBLE, ...[].concat(lines)],
      { paths: { ...host.paths, RT_ROOT: rt, RT_BIN: join(base, 'row-template'), PAYLOAD },
        env: { ...host.env, ...env } });
    return fn({ base, host, rt, run });
  } finally {
    rmSync(base, { recursive: true, force: true });
  }
}

const restarts = (host) => (existsSync(join(host.sys, 'restarts'))
  ? readFileSync(join(host.sys, 'restarts'), 'utf8').split('\n').filter(Boolean).length : 0);

/* The newest format-2 snapshot under backups.v2, as a path the shell can use. */
function newestSnapshot(rt) {
  const dir = join(rt, 'backups.v2');
  if (!existsSync(dir)) return null;
  const names = readdirSync(dir).filter((n) => !n.startsWith('.')).sort().reverse();
  return names.length ? join(dir, names[0]) : null;
}

/* Run a single panel-interface call and print the status beside its output:
   "rc=<status> out=<stdout>". The public verbs print to stdout, so the status
   is captured without losing it (no subshell for the call itself). */
const call = (cmd, label = 'rc') =>
  `o="$(mktemp)"; rc=0; ${cmd} >"$o" 2>"$o.err" || rc=$?; printf '%s=%s out=[%s]\\n' "${label}" "$rc" "$(cat "$o")"; cat "$o.err" >&2; rm -f "$o" "$o.err"`;

/* --- registration and capabilities -------------------------------------------- */

test('openvpn is wired: the adapter defines every frozen verb and declares exactly three capabilities', () => {
  withHost({}, ({ run }) => {
    const r = run(['echo "impl=$(rt_panel_impl_for openvpn)"', 'rt_panel_capabilities openvpn']);
    assert.equal(r.code, 0, r.err);
    assert.match(r.out, /^impl=openvpn$/m);
    assert.deepEqual(r.out.split('\n').slice(1), ['file_placement', 'service_control', 'static_verify'],
      'no live_verify (no endpoint), no selection_read/write (fixed filename), no env/db activation');
  });
});

/* --- detection ----------------------------------------------------------------- */

test('detection needs two independent signals: app dir with main.py, unit, database, CLI', () => {
  const cases = [
    [{}, 0, 'the official layout: main.py + unit + database dir + CLI'],
    [{ unit: false, cli: false }, 0, 'app directory (main.py) and the database'],
    [{ unit: false, cli: false, data: false }, 1, 'main.py alone is one signal: FAILURE, not a guess'],
    [{ main: false, cli: false, data: false }, 1, 'the unit alone'],
    [{ main: false, unit: false, data: false }, 1, 'the CLI alone'],
    [{ main: false, unit: false, cli: false }, 1, 'the data directory alone'],
    [{ main: false, unit: false, data: false, cli: false }, 3, 'nothing: NOT_APPLICABLE'],
  ];
  for (const [opts, want, label] of cases) {
    withHost(opts, ({ run }) => {
      const r = run('rc=0; rt_panel_detect openvpn || rc=$?; echo "rc=$rc"');
      assert.match(r.out, new RegExp(`rc=${want}`), `${label}\n${r.err}`);
    });
  }
});

/* --- activation, and its exact inverse --------------------------------------- */

test('activation replaces the one page byte for byte, saves the original, restarts once; uninstall restores it', () => {
  withHost({}, ({ host, rt, run }) => {
    const r = run([SETUP, TXN,
      call('rt_panel_verify openvpn static', 'static'),
      call('rt_panel_verify openvpn live', 'live'),
      'echo "status=$(rt_panel_status openvpn)"']);
    assert.match(r.out, /rc=0/, r.err);
    assert.match(r.out, /static=0/, r.err);
    assert.match(r.out, /live=2/, 'live verification is UNAVAILABLE for ov-panel (no endpoint)');
    assert.match(r.out, /status=active/);
    assert.equal(sha256(readFileSync(host.page)), sha256(readFileSync(join(rt, 'sub.html'))),
      'the placed page IS the generated page, byte for byte');
    assert.equal(readFileSync(host.page, 'utf8'), readFileSync(join(rt, 'sub.html'), 'utf8'));
    assert.notEqual(sha256(readFileSync(host.page)), sha256(OV_ORIGINAL));
    assert.equal(readFileSync(host.saved(rt), 'utf8'), OV_ORIGINAL, 'the original is saved beside the install root');
    assert.equal(restarts(host), 1, 'the unit was restarted once');

    const u = run(call('rt_panel_uninstall_template openvpn'));
    assert.match(u.out, /rc=0/, u.err);
    assert.equal(readFileSync(host.page, 'utf8'), OV_ORIGINAL, 'the original template is back, byte for byte');
    assert.equal(restarts(host), 2);
    const again = run(call('rt_panel_uninstall_template openvpn', 'rc2'));
    assert.match(again.out, /rc2=3/, `nothing of ours left: NOT_APPLICABLE\n${again.out}\n${again.err}`);
  });
});

test('a stopped unit is not started; its next start serves the replaced file', () => {
  withHost({ running: false }, ({ host, run }) => {
    const r = run([SETUP, TXN, 'echo "status=$(rt_panel_status openvpn)"']);
    assert.match(r.out, /rc=0/, r.err);
    assert.match(r.out, /status=active/);
    assert.equal(restarts(host), 0, 'never started; the file is read on the next request/start');
  });
});

test('a page that is not the saved original is never overwritten, and the activation is refused without mutating', () => {
  withHost({}, ({ host, rt, run }) => {
    // first activation: the panel's original is saved
    run([SETUP, TXN]);
    assert.equal(readFileSync(host.saved(rt), 'utf8'), OV_ORIGINAL, 'the original was saved');
    // the operator replaces the page with their own afterwards
    writeFileSync(host.page, '<p>operator custom page</p>');
    const before = restarts(host);
    const r = run([SETUP, 'rc=0; rt_transaction_run openvpn "$RT_LIVE" || rc=$?; echo "rc=$rc"']);
    assert.match(r.out, /rc=1/, `the transaction failed\n${r.out}\n${r.err}`);
    assert.match(r.err, /not Row-Template's; it was left untouched/);
    assert.equal(readFileSync(host.page, 'utf8'), '<p>operator custom page</p>', 'their page is untouched');
    assert.equal(readFileSync(host.saved(rt), 'utf8'), OV_ORIGINAL, 'the saved original is never replaced by the edited page');
    assert.equal(restarts(host), before, 'no restart happened');
  });
});

test('a failure after the swap rolls back: the original page returns byte for byte and the unit is restarted', () => {
  withHost({}, ({ host, run }) => {
    const r = run([SETUP, 'touch "$RT_TEST_SYSTEMCTL/fail_restart"',
      'rc=0; rt_transaction_run openvpn "$RT_LIVE" || rc=$?; echo "rc=$rc state=$RT_TXN_STATE"']);
    assert.match(r.out, /rc=1 state=(ROLLED_BACK|FAILED)/, r.err);
    assert.equal(readFileSync(host.page, 'utf8'), OV_ORIGINAL, 'the original page is restored byte for byte');
  });
});

test('an operator who edits the saved original or the page later is protected: restore refuses instead of clobbering', () => {
  withHost({}, ({ host, rt, run }) => {
    run([SETUP, TXN]);
    const snap = newestSnapshot(rt);
    assert.ok(snap, 'the transaction left a snapshot');
    /* the operator replaces the page with their own after Row-Template was active */
    writeFileSync(host.page, '<p>changed after activation</p>');
    const r = run(call(`rt_panel_restore_state openvpn ${JSON.stringify(snap.replace(/\\/g, '/'))}`));
    assert.match(r.out, /rc=1/, `${r.out}\n${r.err}`);
    assert.match(r.err, /changed after activation|refusing to overwrite/);
    assert.equal(readFileSync(host.page, 'utf8'), '<p>changed after activation</p>', 'not clobbered');
    /* the saved original is still intact */
    assert.equal(readFileSync(host.saved(rt), 'utf8'), OV_ORIGINAL, 'saved original untouched');
  });
});

test('a re-capture while our page is in place keeps the saved original (never overwrites it with ours)', () => {
  withHost({}, ({ host, rt, run }) => {
    // SETUP only generates the live page (rt_activate places nothing on openvpn),
    // so the host still serves its original template here and the stage captures
    // the ORIGINAL (state=panel).
    const pre = run([SETUP, 'rt_transaction_stage_reset', 'rt_panel_backup_state openvpn',
      'echo "state=$(rt_backup_panel_state "$RT_PANEL_STAGE" openvpn) value=$(rt_backup_panel_selection "$RT_PANEL_STAGE" openvpn)"']);
    assert.match(pre.out, /state=present value=panel/, `${pre.out}\n${pre.err}`);
    // the transaction swaps the page: from here on the capture sees OUR page
    const r = run([TXN, 'rt_transaction_stage_reset',
      'rt_panel_backup_state openvpn',
      'echo "state=$(rt_backup_panel_state "$RT_PANEL_STAGE" openvpn) value=$(rt_backup_panel_selection "$RT_PANEL_STAGE" openvpn)"',
      'echo "aux_state=$(rt_backup_panel_aux "$RT_PANEL_STAGE" openvpn state)"',
      'S="$(rt_backup_create v2 openvpn)"; echo "snap=$S"',
      'echo "snap_state=$(rt_backup_panel_state "$S" openvpn) snap_aux=$(rt_backup_panel_aux "$S" openvpn state)"']);
    assert.match(r.out, /state=present value=row-template/, `${r.out}\n${r.err}`);
    assert.match(r.out, /aux_state=row-template/, `${r.out}\n${r.err}`);
    assert.match(r.out, /snap_state=present snap_aux=row-template/, r.out);
    // and the re-capture did not replace the saved original with our page
    assert.notEqual(sha256(readFileSync(host.saved(rt))), sha256(readFileSync(host.page)),
      'the saved original is the panel template, not the page we placed');
    assert.equal(readFileSync(host.saved(rt), 'utf8'), OV_ORIGINAL, 'saved original never replaced by our page');
  });
});

test('a missing page in the templates directory: state is absent, activation creates it, rollback removes ours', () => {
  withHost({ page: null }, ({ host, run }) => {
    mkdirSync(join(host.app, 'frontend', 'templates'), { recursive: true });
    const before = run([SETUP, 'touch "$RT_TEST_SYSTEMCTL/fail_restart"', TXN]);
    assert.match(before.out, /rc=1/, before.err);
    assert.equal(existsSync(host.page), false, 'the page created by the failed activation is removed again');
    rmSync(join(host.sys, 'fail_restart'));
    const ok = run([SETUP, TXN]);
    assert.match(ok.out, /rc=0/, ok.err);
    assert.equal(existsSync(host.page), true);
    const u = run(call('rt_panel_uninstall_template openvpn'));
    assert.match(u.out, /rc=0/, u.err);
    assert.equal(existsSync(host.page), false, 'absent before: absent after');
  });
});

test('a templates directory that does not exist: backup_state is UNAVAILABLE and the transaction refuses before writing', () => {
  withHost({ templates: false, page: null }, ({ run }) => {
    const r = run([call('rt_panel_backup_state openvpn', 'backup'),
      'rc=0; rt_transaction_run openvpn "$RT_LIVE" || rc=$?; echo "txn=$rc"']);
    assert.match(r.out, /backup=2/, r.err);
    assert.match(r.out, /txn=1/, r.err);
  });
});

test('verify static fails a tampered page; live is UNAVAILABLE; status is unknown without the panel tree', () => {
  withHost({}, ({ host, run }) => {
    run([SETUP, TXN]);
    const good = readFileSync(host.page);
    writeFileSync(host.page, good.toString().replace('Test VPN', 'Tampered'));
    let r = run(call('rt_panel_verify openvpn static'));
    assert.match(r.out, /rc=1/, r.err);
    assert.match(r.err, /placed page differs/);
    writeFileSync(host.page, good);
    r = run([call('rt_panel_verify openvpn static', 'static'), call('rt_panel_verify openvpn live', 'live')]);
    assert.match(r.out, /static=0/);
    assert.match(r.out, /live=2/);
  });
  withHost({ templates: false, page: null }, ({ run }) => {
    const r = run('echo "status=$(rt_panel_status openvpn)"');
    assert.match(r.out, /status=unknown/);
  });
});

test('refresh without `place` only replaces a page that is ours; with `place` it activates', () => {
  withHost({}, ({ host, rt, run }) => {
    /* before activation nothing of ours is placed: NOT_APPLICABLE, no write */
    let r = run([SETUP, call('rt_panel_refresh_page openvpn "$RT_LIVE"')]);
    assert.match(r.out, /rc=3/, `no page of ours is placed yet: NOT_APPLICABLE\n${r.out}\n${r.err}`);
    assert.equal(sha256(readFileSync(host.page)), sha256(OV_ORIGINAL));
    /* a transaction activates the page and saves the original */
    r = run([SETUP, TXN]);
    assert.match(r.out, /rc=0/, `${r.out}\n${r.err}`);
    assert.equal(restarts(host), 1);
    /* refresh with no `place`: the page of ours is replaced, no restart */
    r = run(call('rt_panel_refresh_page openvpn "$RT_LIVE"'));
    assert.match(r.out, /rc=0/, `refresh over a page of ours\n${r.out}\n${r.err}`);
    assert.equal(restarts(host), 1, 'refresh replaces the file, never restarts');
    assert.equal(sha256(readFileSync(host.page)), sha256(readFileSync(join(rt, 'sub.html'))));
  });
});

test('a snapshot for another panel or a wrong file list is refused', () => {
  withHost({}, ({ run }) => {
    const r = run([SETUP, TXN, 'rt_transaction_stage_reset', 'rt_panel_backup_state openvpn',
      'printf "other/file.html\\n" > "$RT_PANEL_STAGE/openvpn/files"',
      'if snap="$(rt_backup_create v2 openvpn 2>/dev/null)"; then rc=0; rt_panel_restore_state openvpn "$snap" || rc=$?; echo "rc=$rc"; else echo "snapshot-refused"; fi']);
    assert.match(r.out, /snapshot-refused|rc=1/, r.err);
  });
});

/* --- the whole life cycle ---------------------------------------------------- */

test('install, verify, rebrand, switch design, roll back and uninstall on an ov-panel host', () => {
  withHost({}, ({ base, host, rt, run }) => {
    const ENV = 'export RT_ASSUME_NONINTERACTIVE=1 RT_SERVICE_NAME="Aurora Net" RT_SUPPORT_URL="" RT_LOGO_REMOVE=1';
    let r = run([ENV, 'rt_cmd_install "$PAYLOAD" </dev/null']);
    assert.equal(r.code, 0, `install\n${r.out}\n${r.err}`);
    assert.match(r.out, /Panel:\s+ov-panel/);
    assert.equal(readFileSync(join(rt, 'PANEL'), 'utf8'), 'openvpn\n');
    assert.ok(readFileSync(host.page, 'utf8').includes('Aurora Net'), 'the placed page carries the branding');
    assert.equal(readFileSync(host.saved(rt), 'utf8'), OV_ORIGINAL, 'the original template was saved');
    assert.equal(restarts(host), 1);

    r = run('rt_cmd_verify');
    assert.equal(r.code, 0, `verify\n${r.out}\n${r.err}`);
    assert.match(r.out, /ov-panel selects the Row-Template page, and the placed page is current/);
    assert.match(r.out, /Live check skipped/);

    r = run(['export RT_ASSUME_NONINTERACTIVE=1 RT_SERVICE_NAME="Borealis" RT_SUPPORT_URL="https://t.me/help"', 'rt_cmd_config </dev/null']);
    assert.equal(r.code, 0, `config\n${r.err}`);
    assert.ok(readFileSync(host.page, 'utf8').includes('Borealis'), 'rebranding refreshes the placed page');
    assert.equal(restarts(host), 1, 'page updates replace the file only: no restart');

    r = run('rt_switch_template editorial');
    assert.equal(r.code, 0, `switch\n${r.err}`);
    const editorial = readFileSync(host.page, 'utf8');
    assert.match(editorial, /data-template="editorial"/, 'the placed page is the new design');
    assert.ok(editorial.includes('Borealis'), 'with the branding carried over');

    r = run('rt_cmd_rollback --auto');
    assert.equal(r.code, 0, `rollback\n${r.err}`);
    assert.doesNotMatch(readFileSync(host.page, 'utf8'), /data-template="editorial"/, 'rolled back to Row');
    r = run('rt_cmd_verify');
    assert.equal(r.code, 0, `verify after rollback\n${r.out}\n${r.err}`);

    r = run('RT_ASSUME_YES=1 rt_cmd_uninstall');
    assert.equal(r.code, 0, `uninstall\n${r.out}\n${r.err}`);
    assert.match(r.out, /ov-panel is back on the subscription page it had before Row-Template/);
    assert.equal(readFileSync(host.page, 'utf8'), OV_ORIGINAL, 'the original template is back, byte for byte');
    assert.equal(existsSync(rt), false, 'the install root (and its saved original) is gone');
    assert.equal(existsSync(join(base, 'row-template')), false, 'and the CLI');
    assert.equal(existsSync(join(host.app, 'main.py')), true, 'ov-panel itself is untouched');

    assert.equal(netAttempts(base), '', 'the life cycle must not touch the network');
  });
});

test('a 3X-UI artifact is refused on openvpn', () => {
  withHost({}, ({ host, run }) => {
    const r = run([SETUP, call('rt_panel_install_template openvpn "$RT_TEMPLATE_STORE/row/template.html"', 'install')]);
    assert.match(r.out, /install=1/, `${r.out}\n${r.err}`);
    assert.equal(readFileSync(host.page, 'utf8'), OV_ORIGINAL);
  });
});
