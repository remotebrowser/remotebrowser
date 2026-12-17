import test from 'node:test';
import assert from 'node:assert/strict';
import { parseTag, readTags, readTagField } from './tags.js';

test('readTags refuses a new tag that starts with status:, whatever its case', () => {
  for (const tag of ['status:qa', 'Status:Running', 'STATUS:x']) {
    assert.match(readTags([tag]).error.message, /cannot start with status:/, tag);
    assert.equal(readTagField([`env:qa, ${tag}`]).error.status, 400, tag);
  }
  assert.deepEqual(readTags(['statusqa', 'my-status:x']).data, ['statusqa', 'my-status:x']);
});

test('parseTag still accepts status: tags, so old browsers can be found by the tag filter', () => {
  assert.equal(parseTag('Status:QA'), 'status:qa');
});
