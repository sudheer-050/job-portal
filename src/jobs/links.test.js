'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { boardDeactivateDecision, classifyJobLink, deriveJobPageUrl, selectButtonTarget } = require('./links');

test('a Greenhouse homepage redirect is gone and is not the button', () => {
    const status = classifyJobLink({
        requestedUrl: 'https://job-boards.greenhouse.io/gitlab/jobs/1',
        finalUrl: 'https://job-boards.greenhouse.io/gitlab?error=true',
        status: 200,
    });
    assert.equal(status, 'gone');
    assert.equal(selectButtonTarget({
        jobUrl: 'https://job-boards.greenhouse.io/gitlab?error=true',
        applyUrl: 'https://job-boards.greenhouse.io/gitlab',
        linkStatus: 'gone',
    }).href, null);
});

test('a live per-job URL stays the button and an apply form is only the fallback', () => {
    const page = 'https://jobs.lever.co/spotify/2a55d6c9-c564-443a-be3e-a3851db5a93b';
    const form = `${page}/apply`;
    assert.equal(classifyJobLink({ requestedUrl: page, finalUrl: page, status: 200 }), 'ok');
    assert.deepEqual(selectButtonTarget({ jobUrl: page, applyUrl: form, linkStatus: 'ok' }), { href: page, kind: 'job_page' });
    assert.deepEqual(selectButtonTarget({ jobUrl: page, applyUrl: form, linkStatus: 'gone' }), { href: form, kind: 'apply_form' });
    assert.equal(deriveJobPageUrl(form), page);
});

test('the first empty board response does not deactivate the company', () => {
    assert.equal(boardDeactivateDecision('ok', 0), 'keep');
    assert.equal(boardDeactivateDecision(undefined, 0), 'keep');
    assert.equal(boardDeactivateDecision('empty', 0), 'all');
    assert.equal(boardDeactivateDecision('ok', 12), 'missing');
});
