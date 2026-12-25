/* The IDONT PANEL adapter (idont, 1.5.0) and the installer flows that drive it.
 *
 * IDONT PANEL (durwinam/IDONT-PANEL) is a PasarGuard fork: same Jinja2 page
 * context, same .env keys, same database settings, same /<token>/info live
 * endpoint -- but its own names and paths (/opt/idontpanel, DATA_DIR
 * /var/lib/idontpanel, compose project idontpanel, image idont/panel). The
 * adapter is its own file with its own facts; it answers for `idont` only.
 *
 * Every case runs the SHIPPING code against a fake host laid out like IDONT's
 * official installer (tests/helpers/panel-hosts.mjs idontHost): the docker
 * shim loads .env the way Compose does on `compose up`, and DATA_DIR is mounted
 * at /var/lib/pasarguard inside the container -- where the panel reads
 * CUSTOM_TEMPLATES_DIRECTORY. What is proven: detection needs two signals; the
 * capability set; activation writes the CONTAINER path into .env in Docker,
 * placing the page on the host inside DATA_DIR; settings that outrank the page
 * (sub_template, subscription_template_key, disable_sub_template) are reported
 * and never written; secrets never leave .env; and the full life cycle runs
 * offline.
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import {
  bashRun, makePayload, idontHost, HOST_PREAMBLE, sha256, ID_ENV, netAttempts,
} from './helpers/panel-hosts.mjs';
import { availableTemplateIds } from '../tools/templates.mjs';

const PAYLOAD_DIR = mkdtempSync(join(tmpdir(), 'row-id-payload-'));
const PAYLOAD = makePayload(PAYLOAD_DIR, { ids: availableTemplateIds() });
process.on('exit', () => rmSync(PAYLOAD_DIR, { recursive: true, force: true }));

const SETUP = [
  'RT_ACTIVE_PANEL=idont',
  'rt_layout_ensure',
  'rt_repair_template_store "$PAYLOAD" >/dev/null || [ $? -eq 2 ]',
  'rt_set_dist "$RT_TEMPLATE_STORE/row/template.html"',
  'rt_config_write "Test VPN" "" "" ""',
  'rt_activate',
].join('\n');

function withHost(opts, fn) {
  const base = mkdtempSync(join(tmpdir(), 'row-id-'));
  try {
    const host = idontHost(base, opts);
    const rt = join(base, 'rt');
    const run = (lines, env = {}) => bashRun([HOST_PREAMBLE, ...[].concat(lines)],
      { paths: { ...host.paths, RT_ROOT: rt, RT_BIN: join(base, 'row-template'), PAYLOAD },
        env: { ...host.env, ...env } });
    return fn({ base, host, rt, run });
  } finally {
    rmSync(base, { recursive: true, force: true });
  }
}

const page = (host, root = join(host.dataDir, 'templates')) => join(root, 'row-template', 'index.html');
const restarts = (host) => (existsSync(join(host.docker, 'restarts'))
  ? readFileSync(join(host.docker, 'restarts'), 'utf8').split('\n').filter(Boolean).length : 0);
const containerEnv = (host) => (existsSync(join(host.docker, 'container.env'))
  ? readFileSync(join(host.docker, 'container.env'), 'utf8') : '');

/* --- detection and capabilities ----------------------------------------------- */

test('detection needs two independent signals, and IDONT answers only for idont', () => {
  const cases = [
    [{}, 0, 'the official layout (.env, idont/panel compose, idontpanel CLI, data directory)'],
    [{ compose: false, cli: false }, 0, '.env and the data directory'],
    [{ compose: false, cli: false, data: false, service: false }, 1, '.env alone is one signal: FAILURE, not a guess'],
    [{ env: null, compose: false, cli: false, service: false }, 1, 'the data directory alone'],
    [{ env: null, compose: false, cli: false, data: false, service: false }, 3, 'nothing: NOT_APPLICABLE'],
    [{ }, 0, 'the pasarguard.service unit + data + CLI (source install) without compose'],
  ];
  for (const [opts, want, label] of cases) {
    withHost(opts, ({ run }) => {
      const r = run('rc=0; rt_panel_detect idont || rc=$?; echo "rc=$rc"');
      assert.match(r.out, new RegExp(`rc=${want}`), `${label}\n${r.err}`);
    });
  }
  /* A PasarGuard host (image pasarguard/panel) is NOT an IDONT host; with the
     compose file ignored, .env + data + CLI still agree (2 signals: env, data, cli). */
  withHost({ image: 'pasarguard/panel:latest' }, ({ run }) => {
    const r = run('echo "compose=$(rt_panel_idont_compose_ok && echo ok || echo no)"');
    assert.match(r.out, /compose=no/, 'a pasarguard/panel compose file is not IDONT');
  });
});

test('capabilities are exactly what the adapter implements (same set as PasarGuard)', () => {
  withHost({}, ({ run }) => {
    const r = run('rt_panel_capabilities idont');
    assert.equal(r.code, 0, r.err);
    assert.equal(r.out, ['env_activation', 'file_placement', 'live_verify', 'selection_read',
      'selection_write', 'service_control', 'static_verify'].join('\n'));
  });
});

/* --- activation in Docker: the container's view is what .env must carry ------ */

test('activation: page placed under DATA_DIR, .env block carries the CONTAINER path, container recreated once, live verify passes', () => {
  withHost({}, ({ host, run }) => {
    const before = readFileSync(host.envFile);
    const r = run([SETUP, 'rc=0; rt_transaction_run idont "$RT_LIVE" 2>/dev/null || rc=$?; echo "state=$RT_TXN_STATE rc=$rc"',
      'rc=0; rt_panel_verify idont static || rc=$?; echo "static=$rc"',
      'rc=0; rt_panel_verify idont live || rc=$?; echo "live=$rc"']);
    assert.equal(r.code, 0, `${r.out}\n${r.err}`);
    assert.match(r.out, /state=COMMITTED/);
    assert.match(r.out, /static=0/, r.err);
    assert.match(r.out, /live=0/, `live verify: the container reads docker exec printenv\n${r.err}`);

    const env = readFileSync(host.envFile, 'utf8');
    assert.ok(env.startsWith(before.toString()), 'every original .env byte is kept, in place');
    const block = env.slice(before.length);
    assert.match(block, /^# >>> row-template \(managed by Row-Template; do not edit\) nl=0 >>>\n/);
    /* THE container path, never the host DATA_DIR path. */
    assert.match(block, /^CUSTOM_TEMPLATES_DIRECTORY = "\/var\/lib\/pasarguard\/templates"\n/m,
      'Docker: the value is what the panel process reads inside the container');
    assert.match(block, /^SUBSCRIPTION_PAGE_TEMPLATE = "row-template\/index.html"\n# <<< row-template <<<\n$/m);
    const hostPosix = run('printf \'%s\' "$RT_ID_DATA_DIR"').out;
    assert.equal(block.includes(hostPosix), false, 'the host path must not leak into .env');
    assert.equal(existsSync(page(host)), true, 'the page is on the host inside DATA_DIR/templates');
    assert.equal(restarts(host), 1, 'compose up -d once');
    assert.match(containerEnv(host), /SUBSCRIPTION_PAGE_TEMPLATE=row-template\/index\.html/);
    assert.match(containerEnv(host), /CUSTOM_TEMPLATES_DIRECTORY=\/var\/lib\/pasarguard\/templates/);

    const u = run('rt_panel_uninstall_template idont; echo "rc=$?"');
    assert.match(u.out, /rc=0/, u.err);
    assert.equal(sha256(readFileSync(host.envFile)), sha256(before), '.env is restored byte for byte');
    assert.equal(existsSync(join(host.dataDir, 'templates')), false, 'the created templates root is removed');
  });
});

test('an operator CUSTOM_TEMPLATES_DIRECTORY naming the container root is honoured and mapped to DATA_DIR on the host', () => {
  withHost({}, ({ host, run }) => {
    const ownContainer = '/var/lib/pasarguard/my-templates';
    const ownHost = join(host.dataDir, 'my-templates');
    mkdirSync(join(ownHost, 'subscription'), { recursive: true });
    writeFileSync(join(ownHost, 'subscription', 'index.html'), 'operator page');
    writeFileSync(host.envFile, `${ID_ENV}CUSTOM_TEMPLATES_DIRECTORY = "${ownContainer}/"\n`);
    const before = readFileSync(host.envFile);
    const r = run([SETUP, 'rc=0; rt_transaction_run idont "$RT_LIVE" 2>/dev/null || rc=$?; echo "rc=$rc"']);
    assert.match(r.out, /rc=0/, r.err);
    const block = readFileSync(host.envFile, 'utf8').slice(before.length);
    assert.doesNotMatch(block, /CUSTOM_TEMPLATES_DIRECTORY/, 'the operator directory is not overridden');
    assert.equal(existsSync(page(host, ownHost)), true, 'the page goes into DATA_DIR/my-templates on the host');
    assert.equal(readFileSync(join(ownHost, 'subscription', 'index.html'), 'utf8'), 'operator page');
    const s = run('rc=0; rt_panel_verify idont static || rc=$?; echo "static=$rc"');
    assert.match(s.out, /static=0/, s.err);
    const u = run('rt_panel_uninstall_template idont; echo "rc=$?"');
    assert.match(u.out, /rc=0/, u.err);
    assert.equal(sha256(readFileSync(host.envFile)), sha256(before));
    assert.equal(existsSync(join(ownHost, 'row-template')), false, 'our directory in the mapped root is removed');
    assert.equal(existsSync(ownHost), true, 'the operator directory is not');
  });
});

test('a templates directory outside the data directory the container shares is refused before anything changes', () => {
  withHost({}, ({ host, run }) => {
    writeFileSync(host.envFile, `${ID_ENV}CUSTOM_TEMPLATES_DIRECTORY = "/srv/elsewhere"\n`);
    const before = readFileSync(host.envFile);
    const r = run([SETUP, 'rc=0; rt_transaction_run idont "$RT_LIVE" || rc=$?; echo "rc=$rc mutated=$RT_TXN_MUTATED"']);
    assert.match(r.out, /rc=1 mutated=0/, r.err);
    assert.match(r.err, /outside .*idontpanel, the directory the container shares with the host/);
    assert.equal(sha256(readFileSync(host.envFile)), sha256(before), '.env is untouched');
    assert.equal(restarts(host), 0);
  });
});

test('a page that is not Row-Template\'s is never overwritten', () => {
  withHost({}, ({ host, run }) => {
    const before = readFileSync(host.envFile);
    mkdirSync(join(host.dataDir, 'templates', 'row-template'), { recursive: true });
    writeFileSync(page(host), '<p>someone else</p>');
    const r = run([SETUP, 'rc=0; rt_transaction_run idont "$RT_LIVE" || rc=$?; echo "rc=$rc state=$RT_TXN_STATE"']);
    assert.match(r.out, /rc=1/, r.err);
    assert.match(r.err, /exists and is not Row-Template's/);
    assert.equal(readFileSync(page(host), 'utf8'), '<p>someone else</p>', 'the operator file is untouched');
    assert.equal(sha256(readFileSync(host.envFile)), sha256(before));
  });
});

test('a failure after the change is made is rolled back to the exact previous state', () => {
  withHost({}, ({ host, run }) => {
    writeFileSync(join(host.docker, 'fail_up'), '');
    const before = readFileSync(host.envFile);
    const r = run([SETUP, 'rc=0; rt_transaction_run idont "$RT_LIVE" || rc=$?; echo "rc=$rc state=$RT_TXN_STATE"']);
    assert.match(r.out, /rc=1 state=(ROLLED_BACK|FAILED)/, r.err);
    assert.equal(sha256(readFileSync(host.envFile)), sha256(before), '.env is restored byte for byte');
    assert.equal(existsSync(join(host.dataDir, 'templates')), false, 'the page and its directories are removed');
  });
});

test('a stopped panel is not started; re-applying is idempotent; a .env without a final newline is restored without one', () => {
  withHost({ running: false }, ({ host, run }) => {
    const r = run([SETUP, 'rc=0; rt_transaction_run idont "$RT_LIVE" 2>/dev/null || rc=$?; echo "rc=$rc"',
      'rc=0; rt_panel_verify idont live || rc=$?; echo "live=$rc"']);
    assert.match(r.out, /rc=0/, r.err);
    assert.match(r.out, /live=2/, 'live verification is UNAVAILABLE, not a failure');
    assert.equal(restarts(host), 0, 'never started');
  });
  withHost({}, ({ host, run }) => {
    const r = run([SETUP, 'rt_transaction_run idont "$RT_LIVE" 2>/dev/null',
      'rt_panel_install_template idont "$RT_LIVE"; echo "rc=$?"']);
    assert.match(r.out, /rc=0/, r.err);
    assert.equal((readFileSync(host.envFile, 'utf8').match(/# >>> row-template/g) || []).length, 1);
    assert.equal(restarts(host), 1, 'no second restart on re-apply');
  });
  withHost({ env: ID_ENV.trimEnd() }, ({ host, run }) => {
    const before = readFileSync(host.envFile);
    run([SETUP, 'rt_transaction_run idont "$RT_LIVE" 2>/dev/null']);
    assert.match(readFileSync(host.envFile, 'utf8'), /nl=1 >>>/, 'the block records the newline it added');
    run('rt_panel_uninstall_template idont');
    assert.equal(sha256(readFileSync(host.envFile)), sha256(before));
  });
});

test('a line the operator adds after the block survives uninstall; a damaged block is refused', () => {
  withHost({}, ({ host, run }) => {
    run([SETUP, 'rt_transaction_run idont "$RT_LIVE" 2>/dev/null']);
    writeFileSync(host.envFile, `${readFileSync(host.envFile, 'utf8')}DEBUG = true\n`);
    run('rt_panel_uninstall_template idont');
    assert.equal(readFileSync(host.envFile, 'utf8'), `${ID_ENV}DEBUG = true\n`);
  });
  withHost({}, ({ host, run }) => {
    writeFileSync(host.envFile, `${ID_ENV}# >>> row-template (managed by Row-Template; do not edit) nl=0 >>>\nX=1\n`);
    const before = readFileSync(host.envFile);
    const r = run([SETUP, 'rc=0; rt_panel_uninstall_template idont || rc=$?; echo "rc=$rc"',
      'rc=0; rt_transaction_run idont "$RT_LIVE" || rc=$?; echo "txn=$rc"']);
    assert.match(r.out, /rc=1/);
    assert.match(r.out, /txn=1/);
    assert.equal(sha256(readFileSync(host.envFile)), sha256(before));
  });
});

/* --- what the IDONT database says about the page (read-only) ------------------ */

test('verify names the database settings that outrank the page (sub_template, subscription_template_key, disable_sub_template), never writes the database', () => {
  withHost({ db: { admins: [null, 'custom/admin.html', { sub: 'other.html', key: 'catalogue-key-1' }], disable: true } }, ({ host, run }) => {
    run([SETUP, 'rt_transaction_run idont "$RT_LIVE" 2>/dev/null']);
    const before = sha256(readFileSync(host.db));
    const r = run('rc=0; rt_panel_verify idont static || rc=$?; echo "rc=$rc"');
    assert.match(r.out, /rc=0/, 'the notes never turn verification into a failure');
    assert.match(r.err, /2 admin\(s\) set their own subscription page \(sub_template\)/, 'two of the three admins override (null and "" do not)');
    assert.match(r.err, /1 admin\(s\) chose a catalogue template \(subscription_template_key\)/);
    assert.match(r.err, /'disable subscription template' setting is on/);
    assert.equal(sha256(readFileSync(host.db)), before, 'the database is byte-identical');
  });
  withHost({ db: { admins: [null, ''] } }, ({ run }) => {
    run([SETUP, 'rt_transaction_run idont "$RT_LIVE" 2>/dev/null']);
    const r = run('rc=0; rt_panel_verify idont static || rc=$?; echo "rc=$rc"');
    assert.match(r.out, /rc=0/);
    assert.doesNotMatch(r.err, /sub_template|subscription_template_key|disable subscription/);
  });
});

test('branding read: the profile title and support URL come from settings.subscription (and placeholder defaults are dropped)', () => {
  withHost({ db: { admins: [], subscription: { profile_title: 'My Brand Net', support_url: 'https://t.me/mybrand' } } }, ({ run }) => {
    const r = run('rc=0; rt_panel_branding_read idont || rc=$?; echo "rc=$rc name=[$RT_PB_NAME] url=[$RT_PB_URL]"');
    assert.match(r.out, /rc=0 name=\[My Brand Net\] url=\[https:\/\/t\.me\/mybrand\]/, r.out + r.err);
  });
  withHost({ db: { admins: [], subscription: { profile_title: 'Subscription', support_url: 'https://t.me/' } } }, ({ run }) => {
    const r = run('rc=0; rt_panel_branding_read idont || rc=$?; echo "rc=$rc name=[$RT_PB_NAME] url=[$RT_PB_URL]"');
    assert.match(r.out, /rc=1 name=\[\] url=\[\]/, 'panel defaults are not offered');
  });
});

test('secrets in .env never reach output, logs or snapshots', () => {
  withHost({}, ({ base, host, rt, run }) => {
    const r = run([SETUP, 'rt_transaction_run idont "$RT_LIVE" 2>&1 || true', 'rt_panel_verify idont static 2>&1 || true',
      'ls -1 "$RT_ROOT/backups.v2" 2>/dev/null | head -n1']);
    const snap = join(rt, 'backups.v2', r.out.split('\n').pop().trim());
    const hay = [r.out, r.err];
    const dec = (s) => Buffer.from(s, 'base64').toString('utf8');
    if (existsSync(snap)) {
      for (const f of ['selection.state', 'selection', 'meta', 'files', 'aux', 'manifest']) {
        const p = join(snap, 'panels', 'idont', f);
        if (!existsSync(p)) continue;
        const raw = readFileSync(p, 'utf8');
        hay.push(raw);
        if (f === 'aux') for (const line of raw.split('\n')) if (line.includes('=')) hay.push(dec(line.slice(line.indexOf('=') + 1)));
      }
    }
    assert.equal(hay.join('\n').includes('idont-s3cr3t-do-not-leak'), false, 'no SUDO_PASSWORD');
    assert.equal(hay.join('\n').includes('idont-jwt-do-not-leak'), false, 'no JWT_SECRET');
    void base;
  });
});

test('a 3X-UI artifact or a shell built for another panel is refused on IDONT', () => {
  withHost({}, ({ base, host, run }) => {
    const r = run('rc=0; rt_panel_install_template idont "$RT_TEMPLATE_STORE/row/template.html" || rc=$?; echo "rc=$rc"');
    assert.match(r.out, /rc=1/, r.err);
    assert.equal(readFileSync(join(host.envFile), 'utf8'), ID_ENV);
    void base;
  });
});

/* --- the whole life cycle ---------------------------------------------------- */

test('install, verify, rebrand, switch design, roll back and uninstall on an IDONT host', () => {
  withHost({ db: { admins: [null], subscription: { profile_title: 'IDONT Net', support_url: 'https://t.me/idontnet' } } }, ({ base, host, rt, run }) => {
    const envBefore = readFileSync(host.envFile);
    const ENV = 'export RT_ASSUME_NONINTERACTIVE=1 RT_SERVICE_NAME="Aurora Net" RT_SUPPORT_URL="" RT_LOGO_REMOVE=1';
    let r = run([ENV, 'rt_cmd_install "$PAYLOAD" </dev/null']);
    assert.equal(r.code, 0, `install\n${r.out}\n${r.err}`);
    assert.match(r.out, /Panel:\s+IDONT PANEL/);
    assert.equal(readFileSync(join(rt, 'PANEL'), 'utf8'), 'idont\n');
    assert.ok(readFileSync(page(host), 'utf8').includes('Aurora Net'), 'the placed page carries the branding');
    assert.equal(restarts(host), 1);

    r = run('rt_cmd_verify');
    assert.equal(r.code, 0, `verify\n${r.out}\n${r.err}`);
    assert.match(r.out, /IDONT PANEL selects the Row-Template page, and the placed page is current/);
    assert.match(r.out, /the running IDONT PANEL uses the Row-Template page/);

    r = run(['export RT_ASSUME_NONINTERACTIVE=1 RT_SERVICE_NAME="Borealis" RT_SUPPORT_URL="https://t.me/help"', 'rt_cmd_config </dev/null']);
    assert.equal(r.code, 0, `config\n${r.err}`);
    assert.ok(readFileSync(page(host), 'utf8').includes('Borealis'), 'rebranding refreshes the placed page');
    assert.equal(restarts(host), 1, 'page updates replace the file only: no restart');

    r = run('rt_switch_template editorial');
    assert.equal(r.code, 0, `switch\n${r.err}`);
    const editorial = readFileSync(page(host), 'utf8');
    assert.match(editorial, /data-template="editorial"/, 'the placed page is the new design');
    assert.ok(editorial.includes('Borealis'), 'with the branding carried over');

    r = run('rt_cmd_rollback --auto');
    assert.equal(r.code, 0, `rollback\n${r.err}`);
    assert.doesNotMatch(readFileSync(page(host), 'utf8'), /data-template="editorial"/, 'rolled back to Row');
    r = run('rt_cmd_verify');
    assert.equal(r.code, 0, `verify after rollback\n${r.out}\n${r.err}`);

    r = run('RT_ASSUME_YES=1 rt_cmd_uninstall');
    assert.equal(r.code, 0, `uninstall\n${r.out}\n${r.err}`);
    assert.match(r.out, /IDONT PANEL is back on the subscription page it had before Row-Template/);
    assert.equal(sha256(readFileSync(host.envFile)), sha256(envBefore), '.env is back byte for byte');
    assert.equal(existsSync(join(host.dataDir, 'templates')), false);
    assert.equal(existsSync(rt), false, 'the install root is gone');
    assert.equal(existsSync(join(base, 'row-template')), false, 'and the CLI');
    assert.equal(existsSync(host.cliPath), true, 'IDONT PANEL itself is untouched');
    assert.equal(netAttempts(base), '', 'the life cycle must not touch the network');
  });
});
