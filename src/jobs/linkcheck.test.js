'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { checkPostingLinks } = require('./linkcheck');

test('checkPostingLinks reads pg result.rows and records the posting id', async () => {
    const updates = [];
    const pool = {
        async query(sql, params) {
            if (String(sql).includes('SELECT')) {
                return { rows: [{ id: 'job-1', job_url: 'https://boards.example.com/acme/jobs/1', apply_url: 'https://boards.example.com/acme/jobs/1/apply' }] };
            }
            updates.push(params);
            return { rows: [] };
        },
    };
    const result = await checkPostingLinks(pool, {
        fetchImpl: async () => ({ status: 404, headers: { get() { return null; } } }),
        lookup: async () => [{ address: '8.8.8.8' }],
    });
    assert.deepEqual(result, [{ id: 'job-1', status: 'gone' }]);
    assert.equal(updates.length, 1);
    assert.equal(updates[0][0], 'job-1');
    assert.equal(updates[0][1], 'gone');
});
