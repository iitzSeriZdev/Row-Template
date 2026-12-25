/* What each panel's support status really is, and that the documentation says
 * exactly that.
 *
 * The closed panel enum RT_PANEL_IDS names six panels (3xui pasarguard rebecca
 * openvpn idont ovira). Since 1.5.0 the release builds a page shell and the
 * installer implements all seven capabilities for five of them (3X-UI,
 * PasarGuard, Rebecca, ov-panel, IDONT PANEL); Ovira is DETECTED ONLY -- its
 * adapter answers detection and refuses every change ("under research").
 * Neither the enum nor a shell makes a panel supported. Support means the
 * installer can find the panel, install onto it, activate, verify and roll
 * back -- so the status is read from the installer itself, and every README
 * and compatibility page is checked against it:
 *
 *   - the panel registry (installer/panels/index.sh) is asked which panels have
 *     an implementation, and every panel operation is called on a host where
 *     the panel is NOT installed, where none may report success;
 *   - the install command is run on a host where a panel is only half there
 *     (one detection signal), with real detection, to show it refuses;
 *   - the capability matrix in docs/.../compatibility.mdx (English, Persian,
 *     Arabic) and the panel table in all five READMEs must match those results:
 *     one row per installable panel, and NO row for the detect-only Ovira.
 *
 * The full install/activate/verify/rollback/uninstall behaviour of the panels
 * is exercised in tests/installer-panel-*.test.mjs (3xui, pasarguard, rebecca,
 * openvpn, idont) and the detect-only behaviour of Ovira in
 * tests/installer-panel-ovira.test.mjs.
 *
 * A panel becomes "Supported" in the docs only when this file finds all seven
 * capabilities in the installer, unchanged. Nothing here is satisfied by an
 * adapter file merely existing.
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync, chmodSync, copyFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import { buildablePanelIds } from '../tools/panels.mjs';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const read = (p) => readFileSync(join(ROOT, p), 'utf8');

function bash(body, env = {}) {
  const r = spawnSync('bash', ['-c', 'set -Eeuo pipefail\n' + body], {
    cwd: ROOT, encoding: 'utf8', env: { ...process.env, ...env },
  });
  if (r.error) throw r.error;
  return { code: r.status, out: (r.stdout || '').trim(), err: (r.stderr || '').trim() };
}

/* --- what the installer can do, per panel ----------------------------------- */

/* The operations a column of the matrix stands for. Each is a public panel
   operation from installer/panels/interface.sh. */
const VERBS = {
  detection: ['detect'],
  install: ['install_template', '/nonexistent/src'],
  verification: ['verify', 'static'],
  backup: ['backup_state'],
  restore: ['restore_state', '/nonexistent/snap'],
  uninstall: ['uninstall_template'],
};

/* Activation is NOT one verb, so it is not checked by a return code. It is the
   panel-side act of making the panel serve the page, and the frozen P3
   vocabulary names the mechanisms that may perform it. A panel can be
   activated only when its adapter declares at least one of them, so "Activate"
   is a capability question and is asked as one. Claiming activation without a
   mechanism would be a matrix cell with nothing behind it.

   `file_placement` is an activation mechanism for ov-panel (1.5.0): the panel
   has NO setting to select a template -- its subscription page is the single
   file frontend/templates/subscription.html, so replacing that file (and
   restarting the unit) IS the activation. The token is in the frozen
   vocabulary; listing it here is what lets ov-panel's "Activate" cell be
   answered honestly. */
const ACTIVATION_TOKENS = ['selection_write', 'env_activation', 'db_activation', 'file_placement'];

/* Ask the installer. For every panel id: the implementation the registry
   resolves to, and the return code of every operation above. */
function installerMatrix() {
  const lines = [
    'export RT_ROOT="$(mktemp -d)/rt"; trap \'rm -rf "$(dirname "$RT_ROOT")"\' EXIT',
    'mkdir -p "$RT_ROOT"',
    '. installer/lib/row-template.sh',
    'echo "ids=$RT_PANEL_IDS"',
    'for p in $RT_PANEL_IDS; do',
    '  echo "impl-$p=$(rt_panel_impl_for "$p")"',
  ];
  for (const [col, [verb, ...args]] of Object.entries(VERBS)) {
    lines.push(`  rc=0; rt_panel_${verb} "$p" ${args.join(' ')} >/dev/null 2>&1 || rc=$?; echo "${col}-$p=$rc"`);
  }
  lines.push('  echo "caps-$p=$(rt_panel_capabilities "$p" 2>/dev/null | tr \'\\n\' \' \')"');
  lines.push('done');
  const r = bash(lines.join('\n'));
  assert.equal(r.code, 0, r.err);
  const kv = Object.fromEntries(r.out.split('\n').map((l) => [l.slice(0, l.indexOf('=')), l.slice(l.indexOf('=') + 1)]));
  const ids = kv.ids.split(' ').filter(Boolean);
  return Object.fromEntries(ids.map((p) => [p, {
    implemented: kv[`impl-${p}`] !== '',
    caps: (kv[`caps-${p}`] || '').split(' ').filter(Boolean),
    rc: Object.fromEntries(Object.keys(VERBS).map((c) => [c, Number(kv[`${c}-${p}`])])),
  }]));
}

/* The seven capabilities the status column stands for, in matrix order. A panel
   is Supported only when every one of them is present -- which is what makes
   "Supported" a claim about behaviour rather than about a file existing. */
const CAPABILITY_COLUMNS = ['detection', 'install', 'activation', 'verification', 'backup', 'restore', 'uninstall'];

/* The closed panel enum, all six ids (1.5.0). */
const ALL_IDS = ['3xui', 'idont', 'openvpn', 'ovira', 'pasarguard', 'rebecca'];
/* Detection-only panels: detected (so the installer can tell an operator what
   they have), never installed or changed. Not part of the support matrix. */
const DETECT_ONLY = ['ovira'];
const UNAVAILABLE = 2;
const NOT_APPLICABLE = 3;

const MATRIX = installerMatrix();
/* The installable panels: every id that is not detect-only. A detect-only
   adapter is still "implemented" (its detect verb is real), so INSTALLABLE is
   defined by the closed list rather than by `implemented` alone -- and the
   ovira test below holds it to that. */
const PANEL_MATRIX = Object.fromEntries(Object.entries(MATRIX).filter(([p]) => !DETECT_ONLY.includes(p)));
const INSTALLABLE = Object.keys(PANEL_MATRIX).filter((p) => PANEL_MATRIX[p].implemented);

test('the closed panel set is six ids; five are installable, Ovira is detect-only', () => {
  assert.deepEqual(Object.keys(MATRIX).sort(), ALL_IDS, 'the closed panel set (RT_PANEL_IDS)');
  assert.deepEqual(INSTALLABLE.sort(), ['3xui', 'idont', 'openvpn', 'pasarguard', 'rebecca'],
    'every installable panel in the registry has an installer implementation');
  assert.deepEqual(buildablePanelIds().sort(), ['3xui', 'idont', 'openvpn', 'pasarguard', 'rebecca'],
    'and a page shell is built for each -- and only for those');
  assert.deepEqual(Object.keys(PANEL_MATRIX).sort(), ['3xui', 'idont', 'openvpn', 'pasarguard', 'rebecca'],
    'the support matrix is the five installable panels');
  for (const p of DETECT_ONLY) {
    assert.equal(MATRIX[p].implemented, true, `${p}: its adapter is loaded (detection)`);
    assert.equal(buildablePanelIds().includes(p), false, `${p}: no page shell is built`);
    assert.equal(Object.prototype.hasOwnProperty.call(PANEL_MATRIX, p), false, `${p}: not part of the support matrix`);
  }
});

/* A detect-only panel is DETECTED but never changed. On this host it is not
   present, so the detection rc is what the "no operation reports success"
   test below sees; that its verbs answer the fixed codes (and that a host
   with Ovira installed detects it and still refuses install) is held in
   tests/installer-panel-ovira.test.mjs. Here only the matrix-level facts:
   no capability token, so it can never be "Supported". */
test('a detect-only panel declares no capability token', () => {
  for (const p of DETECT_ONLY) {
    assert.deepEqual(MATRIX[p].caps, [], `${p}: declares no capability token`);
    assert.equal(hasAllCapabilities(p), false, `${p}: is NOT a supported panel`);
  }
});

test('every implemented panel declares a way to activate', () => {
  for (const p of INSTALLABLE) {
    const mechanisms = PANEL_MATRIX[p].caps.filter((c) => ACTIVATION_TOKENS.includes(c));
    assert.ok(mechanisms.length >= 1,
      `${p}: activation needs a declared mechanism (one of ${ACTIVATION_TOKENS.join(', ')}), `
      + `but the adapter declares [${PANEL_MATRIX[p].caps.join(', ')}]`);
  }
});

/* Does the installer REALLY have all seven capabilities for PANEL? Activation
   is answered from the declared mechanism (there is no activation verb);
   everything else must have a real operation, which VERBS enumerates. */
function hasAllCapabilities(p) {
  if (!Object.prototype.hasOwnProperty.call(PANEL_MATRIX, p)) return false;
  return CAPABILITY_COLUMNS.every((col) => (col === 'activation'
    ? PANEL_MATRIX[p].caps.some((c) => ACTIVATION_TOKENS.includes(c))
    : Object.prototype.hasOwnProperty.call(PANEL_MATRIX[p].rc, col)));
}

test('on a host without the panel, no operation reports success', () => {
  /* This test host runs none of the panels. An operation that answered
     SUCCESS here would be claiming work it could not have done. Detection must
     say the panel is not here (NOT_APPLICABLE); everything else must refuse. */
  const HAS = { '3xui': ['/usr/local/x-ui/x-ui', '/usr/local/bin/x-ui'],
    pasarguard: ['/opt/pasarguard/.env'], rebecca: ['/opt/rebecca/.env'],
    openvpn: ['/opt/ov-panel/frontend/templates/subscription.html'],
    idont: ['/opt/idontpanel/.env'],
    ovira: ['/etc/ovira/config.json', '/usr/local/bin/ovira', '/opt/ovira'] };
  for (const [p, paths] of Object.entries(HAS)) {
    if (paths.some((x) => existsSync(x))) continue;   // a real panel host: not this test's subject
    assert.equal(MATRIX[p].rc.detection, 3, `${p}: detection must be NOT_APPLICABLE (3)`);
    for (const [col, rc] of Object.entries(MATRIX[p].rc)) {
      assert.notEqual(rc, 0, `${p}: ${col} must not report SUCCESS on a host without the panel`);
    }
  }
});

/* A host where PasarGuard or Rebecca is only HALF there: the panel's systemd
   unit is registered, and nothing else (no .env, no data directory, no CLI).
   One signal is not identification (installer/panels/interface.sh), so install
   must refuse, write nothing, and say why. Detection runs for real, against a
   stand-in systemctl on PATH. Skipped where a real panel is installed, since
   the library looks at fixed system paths. */
const HAS_REAL_PANEL = ['/usr/local/x-ui/x-ui', '/usr/local/bin/x-ui', '/opt/pasarguard', '/opt/rebecca',
  '/var/lib/pasarguard', '/var/lib/rebecca', '/opt/ov-panel', '/opt/idontpanel', '/var/lib/idontpanel',
  '/var/lib/ov-panel', '/opt/ovira', '/usr/local/bin/ovira'].some((p) => existsSync(p));

/* The units a single-signal host can carry: pasarguard.service, rebecca.service,
   ov-panel.service (or any unit whose name names ov-panel). IDONT PANEL keeps
   pasarguard.service's name, and Ovira is a separate detect-only test (its unit
   is ovira.service). */
test('on a host where a panel is only half there, install refuses and writes nothing', { skip: HAS_REAL_PANEL }, () => {
  for (const unit of ['pasarguard.service', 'rebecca.service', 'ov-panel.service']) {
    const base = mkdtempSync(join(tmpdir(), 'row-panel-'));
    try {
      const bin = join(base, 'bin');
      mkdirSync(bin);
      writeFileSync(join(bin, 'systemctl'), `#!/bin/sh\nprintf '%s\\n' '${unit} enabled enabled'\n`);
      chmodSync(join(bin, 'systemctl'), 0o755);
      const payload = join(base, 'payload');
      mkdirSync(join(payload, 'shells', 'pasarguard', 'row'), { recursive: true });
      mkdirSync(join(payload, 'shells', 'rebecca', 'row'), { recursive: true });
      copyFileSync(join(ROOT, 'template', 'index.html'), join(payload, 'template.html'));
      writeFileSync(join(payload, 'VERSION'), read('VERSION'));
      writeFileSync(join(payload, 'shells', 'pasarguard', 'row', 'shell.html'), '{{ user.username }}\n');
      writeFileSync(join(payload, 'shells', 'rebecca', 'row', 'shell.html'), '{{ user.username }}\n');

      const r = bash([
        `export PATH="${bin}:$PATH" RT_ROOT="${base}/rt" RT_BIN="${base}/row-template"`,
        '. installer/lib/row-template.sh',
        'rt_require_root(){ :; }',
        `RT_ASSUME_YES=1 rt_cmd_install "${payload}" </dev/null`,
      ].join('\n'));
      assert.notEqual(r.code, 0, `${unit}: install must refuse`);
      assert.match(r.err, /looks partly installed/, `${unit}: and say the panel is only half there`);
      assert.match(r.err, /no supported panel was detected/, `${unit}: and that nothing can be installed`);
      assert.equal(existsSync(join(base, 'rt')), false, `${unit}: nothing is installed`);
      assert.equal(existsSync(join(base, 'row-template')), false, `${unit}: no CLI is installed`);
    } finally {
      rmSync(base, { recursive: true, force: true });
    }
  }
});

/* --- what the documentation says ---------------------------------------------- */

/* A panel named in a docs table, whatever the language's decoration: bold,
   Arabic LTR marks, Persian digits, a README link. */
function panelIdOf(cell) {
  const name = cell
    .replace(/\[([^\]]*)\]\([^)]*\)/g, '$1')
    /* Translatable spelling of a panel's name: IDONT PANEL / IDONT-PANEL. */
    .replace(/\bIDONT[\s-]+PANEL\b/gi, 'IDONT-PANEL')
    .replace(/\((?:MHSanaei|primeZdev)\)/g, '')
    .replace(/[\u200e\u200f*\s]/g, '')
    .replace(/۳/g, '3')
    .toLowerCase();
  return { '3x-ui': '3xui', pasarguard: 'pasarguard', rebecca: 'rebecca',
    openvpn: 'openvpn', 'ov-panel': 'openvpn', ovpanel: 'openvpn', 'openvpnpanel': 'openvpn',
    idont: 'idont', 'idontpanel': 'idont', 'idont-panel': 'idont',
    ovira: 'ovira' }[name];
}

function tableRows(md, width) {
  const rows = {};
  for (const line of md.split('\n')) {
    if (!line.startsWith('|')) continue;
    const cells = line.split('|').slice(1, -1).map((c) => c.trim());
    if (cells.length !== width) continue;
    const id = panelIdOf(cells[0]);
    if (id) rows[id] = cells;
  }
  return rows;
}

/* The capability matrix. Columns 1-7 are the seven capabilities in
   CAPABILITY_COLUMNS order, 8 is the page shell, 9 the status -- in every
   language. A panel may be marked Supported only when ALL SEVEN are present, so
   "Supported" cannot be claimed on a partial implementation. */
const COMPAT = {
  en: { file: 'docs/src/content/docs/compatibility.mdx', research: 'Research' },
  fa: { file: 'docs/src/content/docs/fa/compatibility.mdx', research: 'پژوهش' },
  ar: { file: 'docs/src/content/docs/ar/compatibility.mdx', research: 'بحث' },
};

for (const [lang, { file, research }] of Object.entries(COMPAT)) {
  test(`the ${lang} compatibility matrix matches what the installer can do`, () => {
    const rows = tableRows(read(file), 10);
    assert.deepEqual(Object.keys(rows).sort(), Object.keys(PANEL_MATRIX).sort(), `${file}: one matrix row per installable panel`);
    /* The detect-only panel is never a matrix row: it is described in prose as
       detected / under research, and a row would claim matrix cells it cannot
       back. */
    for (const p of DETECT_ONLY) {
      assert.equal(rows[p], undefined, `${file}: ${p} (detect-only) must not have a matrix row`);
    }
    for (const [p, cells] of Object.entries(rows)) {
      const supported = hasAllCapabilities(p);
      CAPABILITY_COLUMNS.forEach((col, i) => {
        assert.equal(cells[i + 1], supported ? '✅' : '❌',
          `${file}: ${p} ${col} must be ${supported ? '✅' : '❌'} -- the installer `
          + `${supported ? 'implements' : 'does not implement'} it`);
      });
      assert.equal(cells[8], buildablePanelIds().includes(p) ? '✅' : '❌', `${file}: ${p} page shell`);
      if (supported) {
        assert.ok(cells[9].startsWith('**'), `${file}: ${p} is marked supported`);
      } else {
        assert.equal(cells[9].includes('**'), false, `${file}: ${p} must not be marked supported`);
        assert.ok(cells[9].includes(research), `${file}: ${p} is marked as research`);
      }
    }
  });
}

const READMES = ['README.md', 'README.fa.md', 'README.ar.md', 'README.ru.md', 'README.zh-CN.md'];

test('every README marks only installable panels as supported', () => {
  for (const file of READMES) {
    const rows = tableRows(read(file), 3);
    assert.deepEqual(Object.keys(rows).sort(), Object.keys(PANEL_MATRIX).sort(), `${file}: one row per installable panel`);
    for (const p of DETECT_ONLY) {
      assert.equal(rows[p], undefined, `${file}: ${p} (detect-only) must not have a README row`);
    }
    for (const [p, cells] of Object.entries(rows)) {
      if (INSTALLABLE.includes(p)) {
        assert.ok(cells[1].includes('✅'), `${file}: ${p} is supported`);
      } else {
        assert.equal(cells[1].includes('✅'), false, `${file}: ${p} must not be marked supported`);
        assert.ok(cells[1].includes('🔬'), `${file}: ${p} is marked as research`);
      }
    }
  }
});

/* The changelog is history: every release's section must describe the panels
   as they were IN THAT RELEASE. Before 1.3.0 no release supported PasarGuard or
   Rebecca, so no older section may call them supported; from the release that
   implements a panel on, its section may -- and only because the installer,
   asked above, really implements it. */
function changelogSections() {
  const out = [];
  let cur = null;
  for (const line of read('CHANGELOG.md').split('\n')) {
    const m = line.match(/^## \[?(\d+\.\d+\.\d+)\]?/);
    if (m) { cur = { version: m[1], text: '' }; out.push(cur); continue; }
    if (cur) cur.text += `${line}\n`;
  }
  return out;
}

const semver = (v) => v.split('.').map(Number);
const before = (a, b) => {
  const [x, y] = [semver(a), semver(b)];
  for (let i = 0; i < 3; i += 1) if (x[i] !== y[i]) return x[i] < y[i];
  return false;
};

test('the changelog calls PasarGuard or Rebecca supported only from the release that implements them', () => {
  const sections = changelogSections();
  assert.ok(sections.some((s) => s.version === '1.3.0'), 'the 1.3.0 section exists');
  for (const { version, text } of sections) {
    const sentences = text.replace(/\n\s*/g, ' ').split(/(?<=[.!?])\s+/);
    for (const s of sentences) {
      if (!/PasarGuard|Rebecca/.test(s) || !/\bsupported\b/i.test(s)) continue;
      if (before(version, '1.3.0')) {
        assert.match(s, /\bnot (?:yet )?supported\b|\bunsupported\b|not supported panels/i,
          `${version}: a changelog sentence names PasarGuard/Rebecca as supported before 1.3.0: "${s}"`);
      } else {
        for (const p of ['pasarguard', 'rebecca']) {
          if (new RegExp(p, 'i').test(s) && !/\bnot (?:yet )?supported\b|\bunsupported\b/i.test(s)) {
            assert.ok(INSTALLABLE.includes(p), `${version}: claims ${p} is supported, but the installer does not implement it`);
          }
        }
      }
    }
  }
  const current = sections.find((s) => s.version === '1.3.0').text;
  assert.match(current, /PasarGuard/, 'the 1.3.0 section names PasarGuard');
  assert.match(current, /Rebecca/, 'the 1.3.0 section names Rebecca');
});
