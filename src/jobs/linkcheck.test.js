'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { checkPostingLinks } = require('./linkcheck');

// pg returns a Result object ({ rows: [...] }), which is not itself iterable.
function fakePool(selected) {
    const updates = [];
    return {
        updates,
        async query(sql, params) {
            if (/^\s*SELECT/i.test(sql)) return { rows: selected, rowCount: selected.length };
            updates.push(params);
            return { rows: [], rowCount: 1 };
        },
    };
}

const publicLookup = async () => [{ address: '8.8.8.8', family: 4 }];

test('link checker reads rows from the pg Result and records a status for each posting', async () => {
    const pool = fakePool([
        { id: 1, job_url: 'https://jobs.example.com/posting/1', apply_url: null },
        { id: 2, job_url: null, apply_url: 'https://jobs.example.com/posting/2' },
    ]);
    const fetchImpl = async (url) => new Response('<html>This job is no longer available</html>', {
        status: 404, headers: { 'content-type': 'text/html' },
    });
    const updates = await checkPostingLinks(pool, { fetchImpl, lookup: publicLookup });
    assert.equal(updates.length, 2);
    assert.deepEqual(updates.map(u => u.id), [1, 2]);
    assert.equal(pool.updates.length, 2);
    for (const u of updates) assert.ok(['gone', 'blocked', 'ok', 'unchecked'].includes(u.status), u.status);
});

test('link checker handles an empty batch without failing', async () => {
    const pool = fakePool([]);
    const updates = await checkPostingLinks(pool, { fetchImpl: async () => { throw new Error('no fetch expected'); } });
    assert.deepEqual(updates, []);
});
