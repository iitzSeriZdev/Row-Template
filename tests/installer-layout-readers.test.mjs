/* Snapshot readers resolve the same record from BOTH layouts.
 *
 * Format-2 snapshots keep a panel's record at <snap>/panels/<panel>/; the live
 * staging tree (RT_PANEL_STAGE) is flat: <stage>/<panel>/. Every reader
 * (selection.state, selection, meta, files, aux) is called with the snapshot
 * during restore and with the stage during capture/confirmation, so it must
 * find the record in either layout -- and still answer "not touched" when
 * there is no record at all.
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { bashRun, HOST_PREAMBLE } from './helpers/panel-hosts.mjs';

const PROBE = `
d="$(mktemp -d)"; trap 'rm -rf "$d"' EXIT
for R in snap stage; do
  if [ "$R" = snap ]; then root="$d/snap/panels/openvpn"; [ "$R" = snap ] || :; elif [ "$R" = stage ]; then root="$d/stage/openvpn"; else :; fi
  mkdir -p "$root"
  printf 'present\\n' > "$root/selection.state"
  printf 'panel' > "$root/selection"
  printf 'mechanism=env\\nwas_running=1\\n' > "$root/meta"
  printf 'frontend/templates/subscription.html\\n' > "$root/files"
  rt_backup_panel_aux_set "$(dirname "$root")" openvpn state panel >/dev/null
  if [ "$R" = snap ]; then base="$d/snap"; else base="$d/stage"; fi
  echo "== $R"
  echo "state=[$(rt_backup_panel_state "$base" openvpn)]"
  echo "value=[$(rt_backup_panel_selection "$base" openvpn)]"
  rt_backup_panel_meta_check "$base" openvpn && echo "meta=ok" || echo "meta=bad"
  echo "files=[$(rt_backup_panel_files "$base" openvpn | tr '\\n' ' ')]"
  echo "aux=[$(rt_backup_panel_aux "$base" openvpn state)]"
done
echo "== untouched"
echo "state=[$(rt_backup_panel_state "$d/none" openvpn)]"
echo "files=[$(rt_backup_panel_files "$d/none" openvpn)]"
echo "aux=[$(rt_backup_panel_aux "$d/none" openvpn state)]"
`;

test('the snapshot readers find a panel record in the snapshot layout and in the flat stage layout', () => {
  const r = bashRun([HOST_PREAMBLE, PROBE], { paths: { RT_TEST_BIN: tmpdir() }, env: { RT_TEST_SYSTEMCTL: join(tmpdir(), 'row-none') } });
  assert.equal(r.code, 0, r.err);
  for (const layout of ['snap', 'stage']) {
    const block = r.out.split(`== ${layout}\n`)[1]?.split('== ')[0] ?? '';
    assert.match(block, /state=\[present\]/, block);
    assert.match(block, /value=\[panel\]/, block);
    assert.match(block, /meta=ok/, block);
    assert.match(block, /files=\[frontend\/templates\/subscription\.html \]/, block);
    assert.match(block, /aux=\[panel\]/, block);
  }
  assert.match(r.out, /== untouched\nstate=\[\]/, r.out);
  assert.match(r.out, /files=\[\]/, r.out);
  assert.match(r.out, /aux=\[\]/, r.out);
});
