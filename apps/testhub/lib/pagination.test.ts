import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { parsePageParams, pageMeta } from './pagination.ts';

describe('parsePageParams', () => {
  it('parses valid page and pageSize', () => {
    const sp = new URLSearchParams('page=3&pageSize=10');
    assert.deepEqual(parsePageParams(sp), { page: 3, pageSize: 10, skip: 20 });
  });

  it('uses defaults when params are missing', () => {
    const sp = new URLSearchParams();
    assert.deepEqual(parsePageParams(sp), { page: 1, pageSize: 20, skip: 0 });
  });

  it('clamps invalid page values to 1', () => {
    for (const val of ['-3', 'abc', '0', '']) {
      const sp = new URLSearchParams(`page=${val}`);
      assert.equal(parsePageParams(sp).page, 1, `expected page=1 for ${val}`);
    }
  });

  it('clamps pageSize to maxSize and falls back to defaultSize on <= 0 or NaN', () => {
    assert.equal(parsePageParams(new URLSearchParams('pageSize=100000')).pageSize, 100);
    assert.equal(parsePageParams(new URLSearchParams('pageSize=0')).pageSize, 20);
    assert.equal(parsePageParams(new URLSearchParams('pageSize=-5')).pageSize, 20);
    assert.equal(parsePageParams(new URLSearchParams('pageSize=abc')).pageSize, 20);
  });

  it('supports custom defaultSize and maxSize', () => {
    const sp = new URLSearchParams('pageSize=50');
    assert.deepEqual(parsePageParams(sp, { defaultSize: 10, maxSize: 25 }), {
      page: 1,
      pageSize: 25,
      skip: 0,
    });
  });
});

describe('pageMeta', () => {
  it('returns totalPages >= 1 when total is 0', () => {
    assert.deepEqual(pageMeta(0, 1, 20), {
      page: 1,
      pageSize: 20,
      total: 0,
      totalPages: 1,
    });
  });

  it('computes totalPages with ceiling division', () => {
    assert.deepEqual(pageMeta(41, 1, 20), {
      page: 1,
      pageSize: 20,
      total: 41,
      totalPages: 3,
    });
  });
});
