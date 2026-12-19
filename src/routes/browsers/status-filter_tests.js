import test from 'node:test';
import assert from 'node:assert/strict';
import { readBrowserFilters, statusFilterQuery, filterField, STATUS_FILTERS } from './status-filter.js';

const read = (queries) => {
  const { changed: _changed, ...rest } = readBrowserFilters(queries);
  return rest;
};

test('readBrowserFilters keeps the old address form: status and tag', () => {
  assert.deepEqual(read({ status: ['running'], tag: ['QA'] }), { status: 'running', filters: { tag: ['qa'] } });
  assert.deepEqual(read({}), { status: 'active', filters: {} });
  assert.deepEqual(read({ status: ['bogus'], tag: [''] }), { status: 'active', filters: {} });
});

test('readBrowserFilters reads status: and plain entries from the typed text', () => {
  assert.deepEqual(read({ filter: ['status:Terminated env:QA, team:a'] }), {
    status: 'terminated',
    filters: { tag: ['env:qa', 'team:a'] }
  });
  for (const status of STATUS_FILTERS) assert.equal(read({ filter: [`status:${status}`] }).status, status);
});

test('a typed status replaces the status from the address, and typed tags add to the tags', () => {
  assert.deepEqual(read({ status: ['running'], tag: ['a'], filter: ['status:error b'] }), {
    status: 'error',
    filters: { tag: ['a', 'b'] }
  });
  assert.equal(read({ filter: ['status:error status:all'] }).status, 'all');
});

test('readBrowserFilters drops a duplicate tag, whatever its case', () => {
  assert.deepEqual(read({ tag: ['a', 'A'], filter: ['a  ,, A'] }).filters, { tag: ['a'] });
});

test('readBrowserFilters refuses an unknown status, a bad tag, and a character that is not ASCII, also one that lowercases to ASCII', () => {
  for (const queries of [
    { filter: ['status:bogus'] },
    { filter: ['status:'] },
    { filter: ['-a'] },
    { filter: ['a;b'] },
    { filter: ['x'.repeat(33)] },
    { filter: ['Kelvin \u212A'] },
    { filter: ['\u212Aelvin'] },
    { tag: ['\u212A'] },
    { tag: ['two words'] }
  ]) {
    assert.equal(read(queries).error?.status, 400, JSON.stringify(queries));
  }
});

test('a tag that starts with status: in the address is a normal tag, a typed one is a status', () => {
  assert.deepEqual(read({ tag: ['Status:QA'] }), { status: 'active', filters: { tag: ['status:qa'] } });
  assert.deepEqual(read({ tag: ['status:running'], filter: ['status:error'] }), {
    status: 'error',
    filters: { tag: ['status:running'] }
  });
  assert.ok(read({ filter: ['status:qa'] }).error);
});

test('changed says that the address has to be rebuilt, only for typed text', () => {
  assert.equal(readBrowserFilters({ tag: ['a'] }).changed, false);
  assert.equal(readBrowserFilters({ filter: [''] }).changed, true);
});

test('readBrowserFilters allows at most 10 tags', () => {
  const tags = (count) => Array.from({ length: count }, (_, i) => `t${i}`);
  assert.equal(read({ tag: tags(10) }).filters.tag.length, 10);
  assert.match(read({ tag: tags(11) }).error.message, /up to 10 tags/);
});

test('statusFilterQuery repeats the tag key and leaves out the default status', () => {
  assert.equal(statusFilterQuery('active'), '');
  assert.equal(statusFilterQuery('running', { tag: ['a:b', 'c'] }), '?status=running&tag=a%3Ab&tag=c');
  assert.equal(statusFilterQuery('active', { tag: [] }), '');
});

test('filterField makes one pill per entry, with a link that removes only that entry', () => {
  const field = filterField('/browsers', 'running', { tag: ['a', 'b'] });
  assert.deepEqual(
    field.pills.map((pill) => [pill.text, pill.removeUrl]),
    [
      ['status:running', '/browsers?tag=a&tag=b'],
      ['a', '/browsers?status=running&tag=b'],
      ['b', '/browsers?status=running&tag=a']
    ]
  );
  assert.deepEqual(filterField('/browsers', 'active', {}).pills, []);
});

test('the field pattern accepts what the server accepts and refuses what it refuses', () => {
  const pattern = new RegExp(`^(?:${filterField('/browsers', 'active', {}).pattern})$`, 'v');
  for (const text of ['', 'qa', 'status:running', 'Status:Running, env:qa  team:a,', ' ,a', 'statusx', 'status']) {
    assert.ok(pattern.test(text), text);
    assert.equal(read({ filter: [text] }).error, undefined, text);
  }
  for (const text of ['status:bogus', 'status:', 'STATUS:x', '-a', 'a;b', 'status:runningx', 'x'.repeat(33)]) {
    assert.ok(!pattern.test(text), text);
    assert.ok(read({ filter: [text] }).error, text);
  }
});
