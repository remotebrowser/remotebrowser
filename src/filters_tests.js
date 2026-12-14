import test from 'node:test';
import assert from 'node:assert/strict';
import { readFilters, filterSql, describeFilters, filterControls } from './filters.js';

test('readFilters returns the normalized value of the tag filter', () => {
  assert.deepEqual(readFilters({ tag: ['ENV:QA'] }).data, { tag: 'env:qa' });
  assert.deepEqual(readFilters({}).data, {});
});

test('readFilters skips an empty value, so an unused form field means no filter', () => {
  assert.deepEqual(readFilters({ tag: [''] }).data, {});
});

test('readFilters ignores a key that is not a filter', () => {
  assert.deepEqual(readFilters({ color: ['red'], tag: ['a'], before: ['5'], os: ['debian-13'] }).data, { tag: 'a' });
  assert.deepEqual(readFilters({ color: ['red', 'blue'] }).data, {});
});

test('readFilters refuses a value that is not valid for its key', () => {
  for (const queries of [{ tag: ['two words'] }, { tag: ['x'.repeat(33)] }, { tag: ['a\0b'] }, { tag: ['-a'] }]) {
    assert.equal(readFilters(queries).error?.status, 400, JSON.stringify(queries));
  }
});

test('readFilters refuses the same key twice, even when one value is empty', () => {
  assert.match(readFilters({ tag: ['a', 'b'] }).error.message, /only once/);
  assert.equal(readFilters({ tag: ['', 'a'] }).error.status, 400);
});

test('filterSql binds each value as a parameter and joins filters with AND', () => {
  const params = ['workspace'];
  const sql = filterSql({ tag: "x'; DROP TABLE browser_instances; --" }, params);
  assert.equal(sql, ' AND $2 = ANY(tags)');
  assert.deepEqual(params, ['workspace', "x'; DROP TABLE browser_instances; --"]);
  assert.equal(filterSql({}, params), '');
});

test('filterSql throws for a key that is not in the registry', () => {
  assert.throws(() => filterSql({ 'tags) OR (1=1': 'x' }, []), /Unknown filter/);
});

test('describeFilters and filterControls take their labels from the registry', () => {
  assert.deepEqual(describeFilters({ tag: 'env:qa' }), [{ key: 'tag', label: 'Tag', text: 'env:qa' }]);
  assert.deepEqual(filterControls({ tag: 'env:qa' }), [{ key: 'tag', label: 'Tag', options: null, value: 'env:qa' }]);
  assert.deepEqual(filterControls({})[0].value, '');
});
