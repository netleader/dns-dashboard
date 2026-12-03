import assert from 'node:assert/strict';
import { test } from 'node:test';
import { bumpType, nextVersion } from '../../scripts/next-version.ts';

test('AC-1: feat commits (with and without scope) are a minor bump', () => {
  assert.equal(bumpType('feat: add x'), 'minor');
  assert.equal(bumpType('feat(ui): add y'), 'minor');
  assert.equal(bumpType('feat(ui): add y\n\nLonger description of the feature.\nSecond line.'), 'minor');
});

test('AC-2: fix, perf, revert and deps commits are a patch bump', () => {
  assert.equal(bumpType('fix: a'), 'patch');
  assert.equal(bumpType('fix(deps): bump z'), 'patch');
  assert.equal(bumpType('perf: b'), 'patch');
  assert.equal(bumpType('revert: c'), 'patch');
  assert.equal(bumpType('deps: d'), 'patch');
  assert.equal(bumpType('fix(deps): bump z\n\nBumps z from 1.0.0 to 1.0.1.'), 'patch');
});

test('AC-3: a "!" after the type or a BREAKING CHANGE body line is a major bump', () => {
  assert.equal(bumpType('feat!: drop x'), 'major');
  assert.equal(bumpType('fix(api)!: y'), 'major');
  assert.equal(bumpType('fix: y\n\nBREAKING CHANGE: z'), 'major');
  assert.equal(bumpType('fix: y\n\nSome explanation.\nBREAKING CHANGE: z'), 'major');
  assert.equal(bumpType('chore: y\n\nBREAKING-CHANGE: z'), 'major');
});

test('AC-3: BREAKING CHANGE only counts at the start of a body line', () => {
  assert.equal(bumpType('fix: y\n\nThis is not a BREAKING CHANGE: really'), 'patch');
});

test('AC-4: chore, docs, ci, test, refactor, build, style and merge commits are not releasable', () => {
  for (const message of [
    'chore: x',
    'chore(deps-dev): bump y',
    'docs: x',
    'ci(deps): x',
    'test: x',
    'refactor: x',
    'build: x',
    'style: x',
    'Merge pull request #1 from a/b',
    'Merge pull request #22 from netleader/dependabot/npm_and_yarn/app/x\n\nBump the npm group',
  ]) {
    assert.equal(bumpType(message), null, `expected null for ${JSON.stringify(message)}`);
  }
});

test('AC-5: a non-conventional subject is a patch bump', () => {
  assert.equal(bumpType('Fix the server test script'), 'patch');
  assert.equal(bumpType('Group Dependabot updates and ignore major versions'), 'patch');
  assert.equal(bumpType('Update README\n\nMore details here.'), 'patch');
});

test('AC-6: the highest bump wins and lower parts are reset', () => {
  assert.equal(nextVersion('v1.2.3', ['fix: a', 'feat: b', 'chore: c']), '1.3.0');
  assert.equal(nextVersion('v1.2.3', ['fix: a']), '1.2.4');
  assert.equal(nextVersion('v1.2.3', ['feat!: drop x']), '2.0.0');
  assert.equal(nextVersion('v1.2.3', ['chore: c', 'feat: b', 'fix: a', 'feat!: drop x', 'docs: d']), '2.0.0');
  assert.equal(nextVersion('v1.2.3', ['fix: y\n\nBREAKING CHANGE: z']), '2.0.0');
  assert.equal(nextVersion('v1.2.3', ['Merge pull request #1 from a/b', 'Fix the server test script']), '1.2.4');
});

test('AC-6: versions are computed from the given tag, including multi-digit parts', () => {
  assert.equal(nextVersion('v0.9.15', ['feat: x']), '0.10.0');
  assert.equal(nextVersion('v10.20.30', ['fix: x']), '10.20.31');
  assert.equal(nextVersion('v10.20.30', ['fix(api)!: x']), '11.0.0');
  assert.equal(nextVersion('v0.0.9', ['perf: x', 'docs: y']), '0.0.10');
});

test('AC-7: only non-releasable messages or no messages yield null', () => {
  assert.equal(nextVersion('v1.2.3', []), null);
  assert.equal(nextVersion('v1.2.3', ['chore: x']), null);
  assert.equal(
    nextVersion('v1.2.3', ['chore(deps-dev): bump y', 'docs: x', 'ci(deps): x', 'Merge pull request #1 from a/b']),
    null,
  );
});

test('AC-8: without a previous tag the first release is 1.0.0', () => {
  assert.equal(nextVersion(undefined, ['fix: a']), '1.0.0');
  assert.equal(nextVersion(undefined, ['feat: a', 'fix: b']), '1.0.0');
  assert.equal(nextVersion(undefined, ['feat!: drop x']), '1.0.0');
  assert.equal(nextVersion(undefined, ['Initial commit']), '1.0.0');
});

test('AC-9: an invalid last tag throws an Error naming the tag', () => {
  for (const tag of ['1.2', 'vX', 'v1.2.3-rc.1']) {
    assert.throws(
      () => nextVersion(tag, ['fix: a']),
      (err: unknown) => err instanceof Error && err.message.includes(tag),
      `expected an Error mentioning ${tag}`,
    );
  }
});
