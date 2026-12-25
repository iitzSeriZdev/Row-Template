/* Fake panel hosts, for the installer suites.
 *
 * Each host is the panel's OFFICIAL layout (docs/design/*-INSTALLER-AUDIT.md),
 * relocated under a temporary directory:
 *
 *   PasarGuard  opt/pasarguard/{.env,docker-compose.yml}, var/lib/pasarguard/,
 *               usr/local/bin/pasarguard
 *   Rebecca     opt/rebecca/{.env,docker-compose.yml}, var/lib/rebecca/db.sqlite3,
 *               usr/local/bin/rebecca
 *   ov-panel    opt/ov-panel/{main.py,frontend/templates/subscription.html},
 *               var/lib/ov-panel/, a (fake) ov-panel.service, usr/local/bin/ov-panel
 *   IDONT PANEL opt/idontpanel/{.env,docker-compose.yml}, var/lib/idontpanel/,
 *               usr/local/bin/idontpanel
 *   Ovira       etc/ovira/config.json, usr/local/bin/ovira, var/lib/ovira/ (or the
 *               legacy burrow names) -- DETECTION ONLY
 *
 * and the adapters are pointed at it through their RT_PG_* / RT_RB_* / RT_OV_* /
 * RT_ID_* / RT_OVIRA_* location variables -- the same knobs a non-default
 * APP_NAME would use, so no adapter code is bypassed.
 *
 * For ov-panel and Ovira a systemctl double keeps unit state in a directory
 * ($RT_TEST_SYSTEMCTL: units, active, restarts, fail_restart).
 *
 * WHAT IS DOUBLED, AND WHY. Three external programs the adapters talk to:
 *
 *   docker   a shim that keeps "is the panel container running" in a state
 *            directory, and on `compose up` loads the .env the way Docker
 *            Compose does (last assignment wins), so `docker exec printenv`
 *            answers with what a REAL recreated container would hold. It knows
 *            nothing about Row-Template.
 *   sqlite3  forwards to Python's sqlite3 module (as the 3X-UI suite does), so
 *            Rebecca's database is a real SQLite file and every statement the
 *            adapter runs is executed for real.
 *   curl     denied, and the attempt recorded. These suites are offline; see
 *   wget     NET_DENY_SHIM below for what used to leak in through them.
 *
 * Everything else -- the adapters, the transaction engine, the library -- is
 * the shipping code.
 *
 * `sqlite: false` means the host has NO sqlite3, and it is enforced rather than
 * assumed: the child runs with a PATH from which every directory holding a
 * sqlite3 has been removed (pathWithoutSqlite). The adapters gate on
 * `command -v sqlite3`, so shadowing it with a shim that fails would still let
 * the gate pass -- which is exactly how the runner's own sqlite3 changed the
 * outcome of the manual-activation test.
 */

import { spawnSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import { chmodSync, mkdirSync, writeFileSync, readFileSync, copyFileSync, readdirSync, existsSync, symlinkSync, rmSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { delimiter, dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import { build } from '../../tools/build.mjs';
import { assembleShell } from '../../tools/shell.mjs';

export const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..');
export const sha256 = (b) => createHash('sha256').update(b).digest('hex');
export const sq = (s) => `'${String(s).split("'").join("'\\''")}'`;

function workingProgram(candidates, args = ['--version']) {
  for (const c of candidates) {
    const r = spawnSync(c, args, { encoding: 'utf8' });
    if (!r.error && r.status === 0) return c;
  }
  throw new Error(`none of these programs is usable: ${candidates.join(', ')}`);
}
export const PYTHON = workingProgram(process.platform === 'win32' ? ['python', 'python3'] : ['python3', 'python']);

/* Run bash with `set -Eeuo pipefail`. PATHS entries are exported as POSIX
   paths (cygpath on Windows); ENV entries are exported as given. */
export function bashRun(lines, { paths = {}, env = {} } = {}) {
  const head = Object.entries(paths).map(([k, v]) =>
    `${k}="$(cygpath -u ${sq(v)} 2>/dev/null || printf '%s' ${sq(v)})"; export ${k}`);
  // A bare string is ONE line, not one line per character: `...lines` on a
  // string spreads its characters, which turns the script into a column of
  // one-character commands that dies under `set -e` before printing anything.
  // Accept either shape, the way the suites' own `run` helpers do.
  const body = [].concat(lines);
  const script = ['set -Eeuo pipefail',
    'unset RT_TEMPLATE RT_RELEASE_URL RT_RELEASE_DIR RT_ASSUME_YES RT_PANEL RT_SMOKE_URL XUI_DB_FOLDER',
    ...head, ...body].join('\n');
  const r = spawnSync('bash', ['-c', script], {
    cwd: ROOT, encoding: 'utf8', maxBuffer: 64 * 1024 * 1024, env: { ...process.env, ...env },
  });
  if (r.error) throw r.error;
  return { code: r.status, out: (r.stdout || '').trim(), err: (r.stderr || '').trim() };
}

/* The POSIX form of a Windows path, as the shell sees it. */
export function posix(p) {
  const r = spawnSync('bash', ['-c', `cygpath -u ${sq(p)} 2>/dev/null || printf '%s' ${sq(p)}`], { encoding: 'utf8' });
  return (r.stdout || '').trim();
}

/* --- a release payload, laid out exactly as tools/make-release.sh does -------- */

export function makePayload(dir, { ids = ['row', 'editorial'], panels = ['3xui', 'pasarguard', 'rebecca', 'openvpn', 'idont'], version } = {}) {
  const put = (rel, content, mode) => {
    const f = join(dir, rel);
    mkdirSync(dirname(f), { recursive: true });
    writeFileSync(f, content);
    if (mode) chmodSync(f, mode);
  };
  const cp = (rel, src, mode) => put(rel, readFileSync(src), mode);
  cp('template.html', join(ROOT, 'template', 'index.html'));
  put('VERSION', `${version || readFileSync(join(ROOT, 'VERSION'), 'utf8').trim()}\n`);
  cp('install.sh', join(ROOT, 'installer', 'install.sh'), 0o755);
  cp('bin/row-template', join(ROOT, 'installer', 'bin', 'row-template'), 0o755);
  cp('lib/row-template.sh', join(ROOT, 'installer', 'lib', 'row-template.sh'));
  cp('lib/transaction.sh', join(ROOT, 'installer', 'lib', 'transaction.sh'));
  for (const f of readdirSync(join(ROOT, 'installer', 'panels'))) {
    cp(`panels/${f}`, join(ROOT, 'installer', 'panels', f));
  }
  for (const id of ids) {
    const html = id === 'row' ? readFileSync(join(ROOT, 'template', 'index.html')) : Buffer.from(build(true, id).html);
    put(`templates/${id}/template.html`, html);
    put(`templates/${id}/template.html.sha256`, `${sha256(html)}  templates/${id}/template.html\n`);
  }
  for (const panel of panels) {
    for (const id of ids) {
      const html = Buffer.from(assembleShell(panel, id).html);
      put(`shells/${panel}/${id}/shell.html`, html);
      put(`shells/${panel}/${id}/shell.html.sha256`, `${sha256(html)}  shells/${panel}/${id}/shell.html\n`);
    }
  }
  const sums = [];
  const walk = (rel) => {
    for (const e of readdirSync(join(dir, rel), { withFileTypes: true })) {
      const r = rel ? `${rel}/${e.name}` : e.name;
      if (e.isDirectory()) walk(r);
      else if (r !== 'SHA256SUMS') sums.push(`${sha256(readFileSync(join(dir, r)))}  ${r}`);
    }
  };
  walk('');
  put('SHA256SUMS', `${sums.sort().join('\n')}\n`);
  return dir;
}

/* --- the docker shim ------------------------------------------------------------ */

const DOCKER_SHIM = `#!/usr/bin/env bash
# Test double for docker. State lives in $RT_TEST_DOCKER; nothing here knows
# about Row-Template.
set -u
st="\${RT_TEST_DOCKER:?}"
printf '%s\\n' "$*" >> "$st/calls"
envget() {  # KEY FILE: the last assignment, as compose reads it
  awk -v k="$1" '
    { l=$0; sub(/\\r$/,"",l); s=l; sub(/^[ \\t]+/,"",s)
      if (s=="" || substr(s,1,1)=="#") next
      if (substr(s,1,7)=="export ") s=substr(s,8)
      e=index(s,"="); if (!e) next
      kk=substr(s,1,e-1); sub(/[ \\t]+$/,"",kk); if (kk!=k) next
      v=substr(s,e+1); sub(/^[ \\t]+/,"",v); q=substr(v,1,1)
      if (q=="\\"" || q=="\\047") { r=substr(v,2); i=index(r,q); v=(i?substr(r,1,i-1):r) }
      else { c=index(v," #"); if (c) v=substr(v,1,c-1); sub(/[ \\t]+$/,"",v) }
      val=v; f=1 }
    END { if (f) printf "%s", val }' "$2"
}
case "\${1:-}" in
  ps)
    [ -f "$st/running" ] || exit 0
    img="$(cat "$st/image")"
    case "$*" in
      *'{{.Names}} {{.Image}}'*) printf '%s %s\\n' "$(cat "$st/name")" "$img" ;;
      *) printf '%s\\n' "$img" ;;
    esac ;;
  compose)
    shift; file=""
    while [ "$#" -gt 0 ]; do
      case "$1" in -f) file="$2"; shift 2 ;; -p) shift 2 ;; *) break ;; esac
    done
    case "\${1:-}" in
      up)
        [ -f "$st/fail_up" ] && { echo "compose: injected failure" >&2; exit 1; }
        envf="$(dirname "$file")/.env"
        : > "$st/container.env"
        for k in SUBSCRIPTION_PAGE_TEMPLATE CUSTOM_TEMPLATES_DIRECTORY; do
          printf '%s=%s\\n' "$k" "$(envget "$k" "$envf")" >> "$st/container.env"
        done
        touch "$st/running"
        echo up >> "$st/restarts" ;;
      *) : ;;
    esac ;;
  exec)
    shift; shift
    case "\${1:-}" in
      printenv) v="$(grep "^$2=" "$st/container.env" 2>/dev/null | tail -n1 | cut -d= -f2-)"; [ -n "$v" ] || exit 1; printf '%s\\n' "$v" ;;
      test) shift; test "$@" ;;
      *) exit 1 ;;
    esac ;;
  image)
    # image inspect: the image's recorded config (entrypoint, cmd, workdir), or
    # "no such image" when the host has none recorded.
    [ "\${2:-}" = inspect ] && [ -f "$st/inspect" ] || { echo "Error: No such image" >&2; exit 1; }
    cat "$st/inspect" ;;
  version) echo "Docker version 99 (test double)" ;;
  *) exit 0 ;;
esac
`;

/* The image configs `docker image inspect` reports for the two Rebecca
   editions, in the adapter's format (entrypoint, cmd, workdir). Rebecca 1.x
   (Go) runs rebecca-server; the 0.0.x Python edition -- still what Docker
   Hub's rebeccapanel/rebecca:latest is -- runs a script under /code. */
export const REBECCA_IMAGE = {
  go: '["rebecca-server"] null /app',
  python: '["/code/scripts/entrypoint.sh"] null /code',
};

const SQLITE_SHIM = `#!/usr/bin/env bash
# Test double for the sqlite3 CLI: runs the statement with Python's real
# sqlite3 module. Accepts the adapter's "-cmd .timeout N" prefix.
set -u
while [ "$#" -gt 2 ]; do
  case "$1" in -cmd) shift 2 ;; *) shift ;; esac
done
[ -n "\${RT_TEST_SQL_LOG:-}" ] && printf '%s\\n' "$2" >> "$RT_TEST_SQL_LOG"
db="$(cygpath -w "$1" 2>/dev/null || printf '%s' "$1")"
"$RT_TEST_PYTHON" - "$db" "$2" <<'PYEOF'
import sqlite3, sys
# The real sqlite3 writes UTF-8 with bare newlines; a Windows Python would
# otherwise write the console code page and CRLF, and a non-Latin value would
# fail to print at all.
sys.stdout.reconfigure(encoding="utf-8", newline="\\n")
con = sqlite3.connect(sys.argv[1])
try:
    cur = con.execute(sys.argv[2])
    rows = cur.fetchall()
    con.commit()
    for r in rows:
        print("|".join("" if v is None else str(v) for v in r))
finally:
    con.close()
PYEOF
`;

/* --- no network, and no sqlite3 the host happens to have --------------------
 *
 * NETWORK. `rt_complete_install` downloads the release pinned to the INSTALLED
 * version whenever it judges the install short of what that version ships. The
 * panel suites used to build a two-design payload, and RT_TEMPLATES_AVAILABLE
 * names seventeen, so the install was ALWAYS short: on a runner with network the
 * download succeeded, the store was rebuilt from the PUBLISHED release, and the
 * test then compared it against the LOCALLY built artifact. The payloads are
 * complete now, so that download is not reached -- these shims are the guard
 * rail. curl and wget are on PATH in every fake host, they record the attempt
 * and they fail, so a regression fails the suite loudly instead of silently
 * validating a published release against the working tree.
 *
 * SQLITE3. `rt_panel_<panel>_db_ready` gates on `command -v sqlite3`, so a
 * sqlite3 that merely FAILS is not enough -- the command must be unreachable.
 * `sqlite: false` therefore scrubs every directory that holds a sqlite3 out of
 * the child's PATH (see pathWithoutSqlite), rather than trusting that the host
 * has none: ubuntu-latest ships a real one, which is what made the manual
 * activation test pass on the authoring machine and fail on the runner. */
const NET_DENY_SHIM = `#!/usr/bin/env bash
# Test double: this suite has no network. Record the attempt, then fail.
set -u
if [ -n "\${RT_TEST_NET_LOG:-}" ]; then
  printf '%s %s\\n' "\${0##*/}" "$*" >> "$RT_TEST_NET_LOG"
fi
printf 'row-template tests: network access is denied in this suite (%s %s)\\n' "\${0##*/}" "$*" >&2
exit 1
`;

/* A PATH that is the one given, minus every directory that holds a sqlite3
   executable. Those directories are replaced by a mirror of themselves -- the
   same entries, symlinked, without sqlite3 -- so nothing else on the host stops
   resolving. Cached per input, because mirroring /usr/bin is ~1500 links.

   A mirror is only trusted once it is stamped. A run killed by a signal (a
   timeout, a cancelled job) never reaches the exit hook below, and a half-built
   mirror would otherwise be reused on the next run -- and, if `bash` happened to
   be the entry that never got linked, fail in a way that has nothing to do with
   sqlite3.

   Each test process builds its own. `node --test` runs the suites that use it
   side by side, and a mirror they shared was removed by the exit hook of
   whichever finished first, taking bash, grep and the rest of /usr/bin away
   from the others mid-test (`spawnSync bash ENOENT`). */
const mirrors = new Map();
function mirrorWithoutSqlite(dir) {
  const dest = join(tmpdir(), `row-nosqlite-${process.pid}-${sha256(dir).slice(0, 12)}`);
  const stamp = join(dest, '.mirror-complete');
  if (!existsSync(stamp)) {
    rmSync(dest, { recursive: true, force: true });
    mkdirSync(dest, { recursive: true });
    let n = 0;
    for (const entry of readdirSync(dir)) {
      if (entry === 'sqlite3') continue;
      try { symlinkSync(join(dir, entry), join(dest, entry)); n += 1; } catch { /* unreadable entry: skip it */ }
    }
    writeFileSync(stamp, `${n}\n`);
    process.on('exit', () => rmSync(dest, { recursive: true, force: true }));
  }
  return dest;
}

export function pathWithoutSqlite(base = process.env.PATH || '') {
  const hit = mirrors.get(base);
  if (hit) return hit;
  const out = [];
  const seen = new Set();
  for (const dir of base.split(delimiter).filter(Boolean)) {
    if (seen.has(dir)) continue;
    seen.add(dir);
    if (!existsSync(join(dir, 'sqlite3'))) { out.push(dir); continue; }
    out.push(mirrorWithoutSqlite(dir));
  }
  const path = out.join(delimiter);
  mirrors.set(base, path);
  return path;
}

/* The network attempts a fake host recorded. Empty means the suite never tried:
   assert on it, so "this test needs no network" is checked, not assumed. */
export function netAttempts(base) {
  const f = join(base, 'net.log');
  if (!existsSync(f)) return '';
  return readFileSync(f, 'utf8').trim();
}

/* The transaction engine locks with flock and refuses to run without it. Git
   Bash on Windows has none, so -- exactly as tests/installer-transaction.test.mjs
   does -- a minimal double provides flock's contract (an exclusive lock on the
   file behind a descriptor, by an atomic mkdir). A host with a real flock uses
   the real one. */
const FLOCK_SHIM = [
  '#!/usr/bin/env bash',
  'mode=""; fd=""',
  'while [ "$#" -gt 0 ]; do',
  '  case "$1" in',
  '    -n|-x) mode="n"; shift ;;',
  '    -u)    mode="u"; shift ;;',
  '    -*)    shift ;;',
  '    *)     fd="$1"; shift ;;',
  '  esac',
  'done',
  '[ -n "$fd" ] || exit 1',
  'target="$(readlink /proc/self/fd/$fd 2>/dev/null)" || exit 1',
  '[ -n "$target" ] || exit 1',
  'd="$target.d"',
  'case "$mode" in',
  '  u) rmdir "$d" 2>/dev/null; exit 0 ;;',
  'esac',
  'mkdir "$d" 2>/dev/null || exit 1',
  'exit 0',
].join('\n') + '\n';
const HOST_HAS_FLOCK = spawnSync('bash', ['-c', 'command -v flock'], { encoding: 'utf8' }).status === 0;

function shims(base, { sqlite = true } = {}) {
  const bin = join(base, 'shimbin');
  mkdirSync(bin, { recursive: true });
  writeFileSync(join(bin, 'docker'), DOCKER_SHIM);
  chmodSync(join(bin, 'docker'), 0o755);
  // Both downloaders rt_fetch_one can pick, denied in every host.
  for (const prog of ['curl', 'wget']) {
    writeFileSync(join(bin, prog), NET_DENY_SHIM);
    chmodSync(join(bin, prog), 0o755);
  }
  if (!HOST_HAS_FLOCK) {
    writeFileSync(join(bin, 'flock'), FLOCK_SHIM);
    chmodSync(join(bin, 'flock'), 0o755);
  }
  if (sqlite) {
    writeFileSync(join(bin, 'sqlite3'), SQLITE_SHIM);
    chmodSync(join(bin, 'sqlite3'), 0o755);
  }
  return bin;
}

/* --- PasarGuard ------------------------------------------------------------- */

export const PG_ENV = [
  'UVICORN_HOST = "0.0.0.0"',
  'UVICORN_PORT = 8000',
  'SUDO_USERNAME = "admin"',
  'SUDO_PASSWORD = "s3cr3t-Pa55w0rd-do-not-leak"',
  '## Custom page templates.',
  '# CUSTOM_TEMPLATES_DIRECTORY = "/var/lib/pasarguard/templates/"',
  '# SUBSCRIPTION_PAGE_TEMPLATE = "subscription/index.html"',
  'SQLALCHEMY_DATABASE_URL = "sqlite+aiosqlite:////var/lib/pasarguard/db.sqlite3"',
  'JWT_SECRET = "jwt-secret-do-not-leak"',
].join('\n') + '\n';

export function pasarguardHost(base, { running = true, env = PG_ENV, compose = true, cli = true, data = true, db = null } = {}) {
  const app = join(base, 'opt', 'pasarguard');
  const dataDir = join(base, 'var', 'lib', 'pasarguard');
  const cliPath = join(base, 'usr', 'local', 'bin', 'pasarguard');
  const docker = join(base, 'docker-state');
  mkdirSync(app, { recursive: true });
  mkdirSync(docker, { recursive: true });
  if (data) mkdirSync(dataDir, { recursive: true });
  if (env !== null) writeFileSync(join(app, '.env'), env);
  if (compose) {
    writeFileSync(join(app, 'docker-compose.yml'), [
      'services:', '  pasarguard:', '    image: pasarguard/panel:latest', '    restart: always',
      '    env_file: .env', '    network_mode: host', '    volumes:',
      `      - ${posix(dataDir)}:${posix(dataDir)}`, ''].join('\n'));
  }
  if (cli) {
    mkdirSync(dirname(cliPath), { recursive: true });
    writeFileSync(cliPath, '#!/usr/bin/env bash\n# pasarguard management script (test stand-in)\necho pasarguard "$@"\n');
    chmodSync(cliPath, 0o755);
  }
  writeFileSync(join(docker, 'image'), 'pasarguard/panel:latest');
  writeFileSync(join(docker, 'name'), 'pasarguard-pasarguard-1');
  if (running) writeFileSync(join(docker, 'running'), '');
  // With `db`, a SQLite database holding PasarGuard's own columns for the two
  // settings verify reports on: admins.sub_template, and the subscription JSON
  // of the settings row. The .env then points at it, as the official installer's
  // absolute sqlite+aiosqlite URL does.
  let dbPath = null;
  if (db) {
    dbPath = join(dataDir, 'db.sqlite3');
    const statements = [
      'CREATE TABLE admins (id INTEGER PRIMARY KEY, username VARCHAR(34), sub_template VARCHAR(1024))',
      'CREATE TABLE settings (id INTEGER PRIMARY KEY, subscription JSON NOT NULL)',
      `INSERT INTO settings (subscription) VALUES ('${JSON.stringify({ allow_browser_config: true,
        disable_sub_template: Boolean(db.disable), ...(db.subscription || {}) }).split("'").join("''")}')`,
    ];
    (db.admins || []).forEach((t, i) => statements.push(
      `INSERT INTO admins (username, sub_template) VALUES ('a${i}', ${t === null ? 'NULL' : `'${t.split("'").join("''")}'`})`));
    const r = spawnSync(PYTHON, ['-c', [
      'import sqlite3,sys,json',
      'con=sqlite3.connect(sys.argv[1])',
      'for s in json.loads(sys.argv[2]): con.execute(s)',
      'con.commit(); con.close()',
    ].join('\n'), dbPath, JSON.stringify(statements)], { encoding: 'utf8' });
    if (r.status !== 0) throw new Error(r.stderr);
    writeFileSync(join(app, '.env'), readFileSync(join(app, '.env'), 'utf8').replace(
      /^SQLALCHEMY_DATABASE_URL = .*$/m, `SQLALCHEMY_DATABASE_URL = "sqlite+aiosqlite:///${posix(dbPath)}"`));
  }
  const bin = shims(base, { sqlite: Boolean(db) });
  return {
    app, dataDir, cliPath, docker, bin, db: dbPath, envFile: join(app, '.env'),
    paths: {
      RT_PG_APP_DIR: app, RT_PG_DATA_DIR: dataDir, RT_PG_CLI: cliPath,
      RT_TEST_DOCKER: docker, RT_TEST_BIN: bin, RT_TEST_NET_LOG: join(base, 'net.log'),
    },
    // No sqlite3 shim means the host has no sqlite3 as far as the code under
    // test is concerned -- including any sqlite3 the RUNNER ships.
    env: db ? {} : { PATH: pathWithoutSqlite() },
  };
}

/* --- Rebecca -------------------------------------------------------------------- */

export function rebeccaHost(base, { running = true, sqlite = true, url, customDir = null, pageTemplate = 'subscription/index.html',
  rows = 1, admins = [], compose = true, cli = true, edition = 'go', branding = null } = {}) {
  const app = join(base, 'opt', 'rebecca');
  const dataDir = join(base, 'var', 'lib', 'rebecca');
  const cliPath = join(base, 'usr', 'local', 'bin', 'rebecca');
  const docker = join(base, 'docker-state');
  const db = join(dataDir, 'db.sqlite3');
  mkdirSync(app, { recursive: true });
  mkdirSync(dataDir, { recursive: true });
  mkdirSync(docker, { recursive: true });
  const dbUrl = url || `sqlite:///${posix(db)}`;
  writeFileSync(join(app, '.env'), [
    'UVICORN_PORT = 8000',
    'SUDO_PASSWORD = "rebecca-secret-do-not-leak"',
    `SQLALCHEMY_DATABASE_URL = "${dbUrl}"`,
    '',
  ].join('\n'));
  if (compose) {
    writeFileSync(join(app, 'docker-compose.yml'), [
      'services:', '  rebecca:', '    image: rebeccapanel/rebecca:latest', '    env_file: .env',
      '    network_mode: host', '    volumes:', `      - ${posix(dataDir)}:${posix(dataDir)}`, ''].join('\n'));
  }
  if (cli) {
    mkdirSync(dirname(cliPath), { recursive: true });
    writeFileSync(cliPath, '#!/usr/bin/env bash\n# rebecca management script (test stand-in)\necho rebecca "$@"\n');
    chmodSync(cliPath, 0o755);
  }
  writeFileSync(join(docker, 'image'), 'rebeccapanel/rebecca:latest');
  if (edition) writeFileSync(join(docker, 'inspect'), `${REBECCA_IMAGE[edition]}\n`);
  writeFileSync(join(docker, 'name'), 'rebecca-rebecca-1');
  if (running) writeFileSync(join(docker, 'running'), '');
  // Rebecca's own schema for the two tables the adapter reads, plus the
  // columns around them that must survive untouched.
  const statements = [
    `CREATE TABLE subscription_settings (id INTEGER PRIMARY KEY, subscription_url_prefix VARCHAR(512) NOT NULL DEFAULT '',
      subscription_profile_title VARCHAR(255) NOT NULL DEFAULT 'Subscription',
      subscription_support_url VARCHAR(512) NOT NULL DEFAULT 'https://t.me/', custom_templates_directory VARCHAR(512) NULL,
      clash_subscription_template VARCHAR(255) NOT NULL DEFAULT 'clash/default.yml',
      subscription_page_template VARCHAR(255) NOT NULL DEFAULT 'subscription/index.html',
      home_page_template VARCHAR(255) NOT NULL DEFAULT 'home/index.html')`,
    'CREATE TABLE admins (id INTEGER PRIMARY KEY, username TEXT, subscription_settings TEXT)',
  ];
  for (let i = 0; i < rows; i += 1) {
    const last = i === rows - 1;
    statements.push(`INSERT INTO subscription_settings (subscription_support_url, custom_templates_directory, subscription_page_template)
      VALUES ('https://t.me/row${i}', ${last && customDir !== null ? `'${customDir.split("'").join("''")}'` : 'NULL'},
      '${last ? pageTemplate : 'old/page.html'}')`);
  }
  admins.forEach((a, i) => statements.push(`INSERT INTO admins (username, subscription_settings) VALUES ('a${i}', '${a.split("'").join("''")}')`));
  // `branding` sets the title and support URL of the row Rebecca reads (the
  // newest), which is what 1.4.0 offers as this page's name and support link.
  if (branding) {
    const q = (v) => `'${String(v).split("'").join("''")}'`;
    statements.push(`UPDATE subscription_settings SET subscription_profile_title = ${q(branding.title)},
      subscription_support_url = ${q(branding.url)} WHERE id = (SELECT MAX(id) FROM subscription_settings)`);
  }
  const r = spawnSync(PYTHON, ['-c', [
    'import sqlite3,sys,json',
    'con=sqlite3.connect(sys.argv[1])',
    'for s in json.loads(sys.argv[2]): con.execute(s)',
    'con.commit(); con.close()',
  ].join('\n'), db, JSON.stringify(statements)], { encoding: 'utf8' });
  if (r.status !== 0) throw new Error(r.stderr);
  const bin = shims(base, { sqlite });
  return {
    app, dataDir, cliPath, docker, bin, db, envFile: join(app, '.env'),
    paths: {
      RT_RB_APP_DIR: app, RT_RB_DATA_DIR: dataDir, RT_RB_CLI: cliPath,
      RT_TEST_DOCKER: docker, RT_TEST_BIN: bin, RT_TEST_NET_LOG: join(base, 'net.log'),
    },
    // `sqlite: false` must make sqlite3 UNAVAILABLE, not merely broken: the
    // adapters gate on `command -v sqlite3`, so the runner's own sqlite3 has to
    // be off PATH, not shadowed by a shim that exists and fails.
    env: sqlite ? {} : { PATH: pathWithoutSqlite() },
  };
}

/* Read Rebecca's selection row back, from Node, with NULL kept as null. */
export function rebeccaRow(db) {
  const r = spawnSync(PYTHON, ['-c', [
    'import sqlite3,sys,json',
    'con=sqlite3.connect(sys.argv[1])',
    'rows=con.execute("SELECT id,subscription_page_template,custom_templates_directory,subscription_support_url,clash_subscription_template,home_page_template FROM subscription_settings ORDER BY id").fetchall()',
    'print(json.dumps(rows))',
  ].join('\n'), db], { encoding: 'utf8' });
  if (r.status !== 0) throw new Error(r.stderr);
  return JSON.parse(r.stdout);
}

/* --- ov-panel (openvpn) --------------------------------------------------------- */
/* The official layout: /opt/ov-panel (main.py runs backend.app:api), a single
   Jinja2 page at frontend/templates/subscription.html, an ov-panel.service
   systemd unit, and the ov-panel management CLI. The only external program is
   systemctl; the SYSTEMCTL_SHIM below keeps unit state in a directory. */
const SYSTEMCTL_SHIM = `#!/usr/bin/env bash
# Test double for systemctl. State lives in $RT_TEST_SYSTEMCTL: units (one per
# line), active (one per line), fail_restart (when present, restart fails),
# restarts (a log). Nothing here knows about Row-Template.
set -u
st="\${RT_TEST_SYSTEMCTL:?}"
printf '%s\\n' "$*" >> "$st/calls"
active() { grep -Fxq "$1" "$st/active" 2>/dev/null; }
case "\${1:-}" in
  list-unit-files)
    [ -f "$st/units" ] && while IFS= read -r u; do [ -n "$u" ] && printf '%s enabled enabled\\n' "$u"; done < "$st/units"
    exit 0 ;;
  show)
    # show -p WorkingDirectory --value UNIT
    unit="\${@: -1}"
    if [ -f "$st/workdir.$unit" ]; then cat "$st/workdir.$unit"; else exit 1; fi
    exit 0 ;;
  is-active)
    unit="\${@: -1}"
    active "$unit" && exit 0 || exit 3 ;;
  restart|start|stop)
    unit="\${@: -1}"
    if [ "$1" = "restart" ] || [ "$1" = "start" ]; then
      if [ -f "$st/fail_restart" ]; then echo "systemctl: injected failure" >&2; exit 1; fi
      echo "$1 $unit" >> "$st/restarts"
      if ! active "$unit"; then printf '%s\\n' "$unit" >> "$st/active"; fi
    else
      grep -Fxv "$unit" "$st/active" > "$st/active.tmp" 2>/dev/null || : > "$st/active.tmp"; mv -f "$st/active.tmp" "$st/active"
    fi
    exit 0 ;;
  enable) exit 0 ;;
  *) exit 0 ;;
esac
`;

export function systemctlState(base, { units = [], active = [] } = {}) {
  const st = join(base, 'systemctl-state');
  mkdirSync(st, { recursive: true });
  if (units) writeFileSync(join(st, 'units'), units.map((u) => `${u}\n`).join(''));
  if (active) writeFileSync(join(st, 'active'), active.map((u) => `${u}\n`).join(''));
  return st;
}

export const OV_ORIGINAL = `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><title>ov-panel subscription</title></head>
<body><h1>{{ name }}</h1><p>Your subscription expires {{ expiry_date }}.</p></body></html>
`;
export const OV_APP_MAIN = `import sys\nfrom backend.app import api\nuvicorn.run("backend.app:api", reload=True)\n`;

export function openvpnHost(base, { running = true, main = true, unit = true, data = true, cli = true, page = OV_ORIGINAL,
  templates = true } = {}) {
  const app = join(base, 'opt', 'ov-panel');
  const dataDir = join(base, 'var', 'lib', 'ov-panel');
  const cliPath = join(base, 'usr', 'local', 'bin', 'ov-panel');
  mkdirSync(app, { recursive: true });
  if (page !== null) {
    const dir = join(app, 'frontend', 'templates');
    if (templates) mkdirSync(dir, { recursive: true });
    if (templates) writeFileSync(join(dir, 'subscription.html'), page);
  }
  if (main) writeFileSync(join(app, 'main.py'), OV_APP_MAIN);
  if (data) { mkdirSync(dataDir, { recursive: true }); writeFileSync(join(dataDir, 'ov-panel.db'), ''); }
  if (cli) {
    mkdirSync(dirname(cliPath), { recursive: true });
    writeFileSync(cliPath, '#!/usr/bin/env bash\n# ov-panel management script (test stand-in)\necho ov-panel "$@"\n');
    chmodSync(cliPath, 0o755);
  }
  const bin = shims(base, { sqlite: false });
  writeFileSync(join(bin, 'systemctl'), SYSTEMCTL_SHIM);
  chmodSync(join(bin, 'systemctl'), 0o755);
  const sys = systemctlState(base, { units: unit ? ['ov-panel.service'] : [], active: running ? ['ov-panel.service'] : [] });
  return {
    app, dataDir, cliPath, bin, page: join(app, 'frontend', 'templates', 'subscription.html'), sys,
    saved: (rtRoot) => join(rtRoot, 'saved', 'ov-panel-subscription.html'),
    paths: {
      RT_OV_APP_DIR: app, RT_OV_DATA_DIR: dataDir, RT_OV_CLI: cliPath, RT_OV_UNIT: 'ov-panel.service',
      RT_TEST_BIN: bin, RT_TEST_SYSTEMCTL: sys, RT_TEST_NET_LOG: join(base, 'net.log'),
    },
    env: { PATH: pathWithoutSqlite() },
  };
}

/* --- IDONT PANEL ------------------------------------------------------------------ */
/* A PasarGuard fork: /opt/idontpanel/{.env,docker-compose.yml}, data in
   /var/lib/idontpanel (mounted at /var/lib/pasarguard inside the container,
   where the panel reads its template settings), the idontpanel CLI. Same
   docker + sqlite doubles as PasarGuard. */
export const ID_ENV = [
  'UVICORN_HOST = "0.0.0.0"',
  'UVICORN_PORT = 8000',
  'SUDO_USERNAME = "admin"',
  'SUDO_PASSWORD = "idont-s3cr3t-do-not-leak"',
  'IDONTPANEL_IMAGE = "idont/panel:0.9.8"',
  '## Custom page templates.',
  '# CUSTOM_TEMPLATES_DIRECTORY = "/var/lib/pasarguard/templates/"',
  '# SUBSCRIPTION_PAGE_TEMPLATE = "subscription/index.html"',
  'SQLALCHEMY_DATABASE_URL = "sqlite+aiosqlite:////var/lib/pasarguard/db.sqlite3"',
  'JWT_SECRET = "idont-jwt-do-not-leak"',
].join('\n') + '\n';

export function idontHost(base, { running = true, env = ID_ENV, compose = true, cli = true, data = true, db = null,
  service = true, image = '${IDONTPANEL_IMAGE:-idont/panel:0.9.8}' } = {}) {
  const app = join(base, 'opt', 'idontpanel');
  const dataDir = join(base, 'var', 'lib', 'idontpanel');
  const cliPath = join(base, 'usr', 'local', 'bin', 'idontpanel');
  const docker = join(base, 'docker-state');
  mkdirSync(app, { recursive: true });
  mkdirSync(docker, { recursive: true });
  if (data) mkdirSync(dataDir, { recursive: true });
  if (env !== null) writeFileSync(join(app, '.env'), env);
  if (compose) {
    writeFileSync(join(app, 'docker-compose.yml'), [
      'services:', '  pasarguard:', `    image: ${image}`, '    restart: always',
      `    container_name: idontpanel`, '    env_file: .env', '    network_mode: host', '    volumes:',
      `      - ${posix(dataDir)}:/var/lib/pasarguard`, `      - ${posix(app)}:/opt/idontpanel`, ''].join('\n'));
  }
  if (cli) {
    mkdirSync(dirname(cliPath), { recursive: true });
    writeFileSync(cliPath, '#!/usr/bin/env bash\n# idontpanel management script (test stand-in)\necho idontpanel "$@"\n');
    chmodSync(cliPath, 0o755);
  }
  writeFileSync(join(docker, 'image'), 'idont/panel:0.9.8');
  writeFileSync(join(docker, 'name'), 'idontpanel');
  if (running) writeFileSync(join(docker, 'running'), '');
  let dbPath = null;
  if (db) {
    dbPath = join(dataDir, 'db.sqlite3');
    const statements = [
      'CREATE TABLE admins (id INTEGER PRIMARY KEY, username VARCHAR(34), sub_template VARCHAR(1024), subscription_template_key VARCHAR(64))',
      'CREATE TABLE settings (id INTEGER PRIMARY KEY, subscription JSON NOT NULL)',
      `INSERT INTO settings (subscription) VALUES ('${JSON.stringify({ allow_browser_config: true,
        disable_sub_template: Boolean(db.disable), ...(db.subscription || {}) }).split("'").join("''")}')`,
    ];
    (db.admins || []).forEach((t, i) => {
      const row = (t && typeof t === 'object') ? { sub: t.sub ?? null, key: t.key ?? null } : { sub: typeof t === 'string' ? t : null, key: null };
      statements.push(`INSERT INTO admins (username, sub_template, subscription_template_key) VALUES ('a${i}', ${row.sub === null ? 'NULL' : `'${row.sub.split("'").join("''")}'`}, ${row.key === null ? 'NULL' : `'${row.key.split("'").join("''")}'`})`);
    });
    const r = spawnSync(PYTHON, ['-c', [
      'import sqlite3,sys,json',
      'con=sqlite3.connect(sys.argv[1])',
      'for s in json.loads(sys.argv[2]): con.execute(s)',
      'con.commit(); con.close()',
    ].join('\n'), dbPath, JSON.stringify(statements)], { encoding: 'utf8' });
    if (r.status !== 0) throw new Error(r.stderr);
  }
  const bin = shims(base, { sqlite: Boolean(db) });
  if (service) {
    writeFileSync(join(bin, 'systemctl'), SYSTEMCTL_SHIM);
    chmodSync(join(bin, 'systemctl'), 0o755);
    systemctlState(base, { units: ['pasarguard.service'], active: running ? ['pasarguard.service'] : [] });
  }
  return {
    app, dataDir, cliPath, docker, bin, db: dbPath, envFile: join(app, '.env'),
    paths: {
      RT_ID_APP_DIR: app, RT_ID_DATA_DIR: dataDir, RT_ID_CLI: cliPath,
      RT_TEST_DOCKER: docker, RT_TEST_BIN: bin, RT_TEST_NET_LOG: join(base, 'net.log'),
      RT_TEST_SYSTEMCTL: join(base, 'systemctl-state'),
    },
    env: db ? {} : { PATH: pathWithoutSqlite() },
  };
}

/* --- Ovira (detect-only) ------------------------------------------------------------ */
export function oviraHost(base, { bin = true, etc = true, unit = true, data = true, kind = 'ovira' } = {}) {
  const binPath = join(base, 'usr', 'local', 'bin', kind);
  const etcDir = join(base, 'etc', kind);
  const dataDir = join(base, 'var', 'lib', kind);
  if (etc) { mkdirSync(etcDir, { recursive: true }); writeFileSync(join(etcDir, 'config.json'), '{"subTheme":"night"}\n'); }
  if (data) mkdirSync(dataDir, { recursive: true });
  if (bin) {
    mkdirSync(dirname(binPath), { recursive: true });
    writeFileSync(binPath, '#!/usr/bin/env bash\n# Ovira (burrow) binary (test stand-in)\necho burrow "$@"\n');
    chmodSync(binPath, 0o755);
  }
  const shimBin = shims(base, { sqlite: false });
  if (unit) {
    writeFileSync(join(shimBin, 'systemctl'), SYSTEMCTL_SHIM);
    chmodSync(join(shimBin, 'systemctl'), 0o755);
    systemctlState(base, { units: [`${kind}.service`], active: [`${kind}.service`] });
  }
  const paths = { RT_TEST_BIN: shimBin, RT_TEST_SYSTEMCTL: join(base, 'systemctl-state'), RT_TEST_NET_LOG: join(base, 'net.log') };
  if (kind === 'ovira') Object.assign(paths, { RT_OVIRA_BIN: binPath, RT_OVIRA_ETC: etcDir, RT_OVIRA_DATA: dataDir, RT_OVIRA_UNIT: 'ovira.service' });
  else Object.assign(paths, { RT_OVIRA_BURROW: binPath, RT_OVIRA_ETC_BURROW: etcDir, RT_OVIRA_DATA_BURROW: dataDir, RT_OVIRA_UNIT_BURROW: 'burrow.service' });
  return { binPath, etcDir, dataDir, shimBin, paths, env: { PATH: pathWithoutSqlite() } };
}

/* The bash preamble that points the library at a fake host: the shims first
   on PATH, the host's paths exported, and root checks stubbed (the suite does
   not run as root). */
export const HOST_PREAMBLE = [
  'export PATH="$RT_TEST_BIN:$PATH"',
  `export RT_TEST_PYTHON=${sq(PYTHON)}`,
  '. installer/lib/row-template.sh',
  'rt_require_root(){ :; }',
  'rt_detect_xui(){ RT_XUI_BIN=""; RT_XUI_UNIT=""; return 1; }',
  'trap "rt_cleanup" EXIT',
].join('\n');

export function copyInto(src, dest) {
  mkdirSync(dirname(dest), { recursive: true });
  copyFileSync(src, dest);
}
