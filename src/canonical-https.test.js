'use strict';
const assert = require('node:assert/strict');
const redirect = require('./canonical-https');

const cases = [
  ['myhai.org', 'http', 'https://myhai.org/jobs/?query=engineer'],
  ['sudheerkumargandiboyana.com', 'http', 'https://sudheerkumargandiboyana.com/jobs/?query=engineer'],
  ['myhai.org', 'https', null],
  ['sudheerkumargandiboyana.com', 'https', null],
  ['localhost', 'http', null],
  ['attacker.example', 'http', null],
  ['myhai.org', undefined, null],
];

for (const [hostname, protocol, expected] of cases) {
  let target = null;
  let continued = false;
  redirect(
    { hostname, originalUrl: '/jobs/?query=engineer', get: () => protocol },
    { redirect(status, url) { assert.equal(status, 308); target = url; } },
    () => { continued = true; }
  );
  assert.equal(target, expected, hostname);
  assert.equal(continued, expected === null);
}

console.log(`${cases.length} HTTPS redirect checks passed`);
