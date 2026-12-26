import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import {
  mkdtempSync,
  mkdirSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { runPolicy } from '../scripts/github/grace-policy-gate.mjs';

function git(root, ...args) {
  return execFileSync('git', args, { cwd: root, encoding: 'utf8' }).trim();
}

function write(root, path, content) {
  const target = join(root, path);
  mkdirSync(join(target, '..'), { recursive: true });
  writeFileSync(target, content);
}

function commitAll(root, message) {
  git(root, 'add', '-A');
  git(root, 'commit', '-m', message);
  return git(root, 'rev-parse', 'HEAD');
}

function createRepository() {
  const root = mkdtempSync(join(tmpdir(), 'kafedra-grace-combined-'));
  git(root, 'init');
  git(root, 'config', 'user.name', 'GRACE test');
  git(root, 'config', 'user.email', 'grace@example.invalid');
  return root;
}

const spec = (id, status = 'approved') =>
  `<GraceChangeSpec graceVersion="4.0" status="${status}"><${id}><Summary>x</Summary></${id}></GraceChangeSpec>`;
const plan = (id, status = 'approved') =>
  `<GraceChangePlan graceVersion="4.0" status="${status}"><${id}><ObservedWriteScope><Glob>.grace/changes/active/${id}/**</Glob><File>docs/change.md</File></ObservedWriteScope></${id}></GraceChangePlan>`;

function archiveOldChange(root, id, { mutate = false } = {}) {
  mkdirSync(join(root, '.grace/changes/archive'), { recursive: true });
  renameSync(
    join(root, `.grace/changes/active/${id}`),
    join(root, `.grace/changes/archive/${id}`)
  );
  for (const name of ['spec.xml', 'plan.xml']) {
    const path = join(root, `.grace/changes/archive/${id}/${name}`);
    const source = readFileSync(path, 'utf8');
    let terminal = source.replace('status="approved"', 'status="applied"');
    if (mutate && name === 'plan.xml') terminal = terminal.replace('</ObservedWriteScope>', '<File>unexpected.txt</File></ObservedWriteScope>');
    writeFileSync(path, terminal);
  }
}

function addNewChange(root, id) {
  write(root, `.grace/changes/active/${id}/spec.xml`, spec(id));
  write(root, `.grace/changes/active/${id}/plan.xml`, plan(id));
  write(root, 'docs/change.md', 'implemented\n');
}

test('policy permits terminal archive together with the next governed change', () => {
  const root = createRepository();
  try {
    const oldId = 'C-OLD';
    const newId = 'C-NEW';
    write(root, `.grace/changes/active/${oldId}/spec.xml`, spec(oldId));
    write(root, `.grace/changes/active/${oldId}/plan.xml`, plan(oldId));
    write(root, 'docs/change.md', 'baseline\n');
    const base = commitAll(root, 'approved old change');

    archiveOldChange(root, oldId);
    addNewChange(root, newId);
    commitAll(root, 'archive old and implement new');

    const result = runPolicy({ root, base, head: 'HEAD', mode: 'pr' });
    assert.equal(result.lifecycle, 'active');
    assert.equal(result.stage, 'implementation');
    assert.equal(result.changeId, newId);
    assert.equal(result.archivedChangeId, oldId);
    assert.equal(result.archiveStatus, 'applied');
    assert.equal(result.assertionMode, 'final');
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('combined transition still rejects mutation of the archived contract', () => {
  const root = createRepository();
  try {
    const oldId = 'C-OLD';
    const newId = 'C-NEW';
    write(root, `.grace/changes/active/${oldId}/spec.xml`, spec(oldId));
    write(root, `.grace/changes/active/${oldId}/plan.xml`, plan(oldId));
    write(root, 'docs/change.md', 'baseline\n');
    const base = commitAll(root, 'approved old change');

    archiveOldChange(root, oldId, { mutate: true });
    addNewChange(root, newId);
    commitAll(root, 'mutate old archive and implement new');

    assert.throws(
      () => runPolicy({ root, base, head: 'HEAD', mode: 'pr' }),
      /plan\.xml changed during archive transition/
    );
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

function prepareLegacyPair(t, { existingNext = false } = {}) {
  const root = createRepository();
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const ids = ['C-FIRST', 'C-SECOND'];
  for (const id of ids) {
    const text = id === ids[1]
      ? '<Command>npm run check && npm test && npm run smoke</Command>'
        + '<Command>one &amp;&amp; two</Command><!-- <Command>a && b</Command> -->'
      : '';
    write(root, `.grace/changes/active/${id}/spec.xml`, spec(id));
    write(root, `.grace/changes/active/${id}/plan.xml`, plan(id).replace('<ObservedWriteScope>', text + '<ObservedWriteScope>'));
  }
  if (existingNext) addNewChange(root, 'C-NEW');
  write(root, 'docs/change.md', 'baseline\n');
  const base = commitAll(root, 'legacy parallel active contracts');
  for (const id of ids) archiveOldChange(root, id);
  const second = join(root, '.grace/changes/archive/C-SECOND/plan.xml');
  const escaped = readFileSync(second, 'utf8').replace('check && npm test && npm', 'check &amp;&amp; npm test &amp;&amp; npm');
  writeFileSync(second, escaped);
  return { root, base, second, escaped };
}

test('two independent terminal moves allow command escaping alongside one new approved contract', t => {
  const { root, base } = prepareLegacyPair(t);
  addNewChange(root, 'C-NEW');
  const head = commitAll(root, 'archive two and implement next');
  const result = runPolicy({ root, base, head, mode: 'pr' });
  assert.equal(result.changeId, 'C-NEW');
  assert.equal(result.assertionMode, 'final');
  assert.deepEqual(result.archivedChanges, [
    { changeId: 'C-FIRST', status: 'applied' },
    { changeId: 'C-SECOND', status: 'applied' }
  ]);
  assert.deepEqual(result.governed, ['docs/change.md']);
  write(root, 'docs/outside.md', 'not included');
  const outside = commitAll(root, 'outside active scope');
  assert.throws(() => runPolicy({ root, base, head: outside }), /outside C-NEW scope/u);
});

test('both terminal moves are immutable, including command text, comments and already escaped XML', t => {
  const { root, base, second, escaped } = prepareLegacyPair(t);
  addNewChange(root, 'C-NEW');
  for (const mutation of [
    escaped.replace('npm test', 'npm run other'),
    escaped.replace('one &amp;&amp; two', 'one && two'),
    escaped.replace('a && b', 'a &amp;&amp; b'),
    escaped.replace('docs/change.md', 'docs/other.md')
  ]) {
    writeFileSync(second, mutation);
    const head = commitAll(root, 'invalid second archive');
    assert.throws(() => runPolicy({ root, base, head }), /C-SECOND: plan\.xml changed during archive transition/u);
  }
  writeFileSync(second, escaped);
  write(root, '.grace/changes/archive/C-FIRST/extra.md', 'unapproved');
  const head = commitAll(root, 'invalid first archive');
  assert.throws(() => runPolicy({ root, base, head }), /C-FIRST: archive must preserve the exact bundle file set/u);
});

test('several archives need a new complete contract, not an absent or pre-existing one', t => {
  for (const existingNext of [false, true]) {
    const { root, base } = prepareLegacyPair(t, { existingNext });
    if (existingNext) {
      write(root, '.grace/changes/active/C-NEW/spec.xml', spec('C-NEW').replace('>x<', '>changed<'));
      write(root, 'docs/change.md', 'unrelated\n');
    }
    const head = commitAll(root, 'no new contract');
    assert.throws(() => runPolicy({ root, base, head, mode: 'branch' }), /require exactly one new active/u);
  }
});
