'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const {
    applyToJob, bytesOfAttachment, resumeAttachment, runBatch, sha256Buffer,
} = require('./direct');

const ORIGINAL_BYTES = Buffer.from([0x25, 0x50, 0x44, 0x46, 0x2d, 0x31, 0x2e, 0x34, 0x0a, 0xff, 0x00, 0x10, 0x7f, 0x20]);
const RESUME_TEXT = 'Jordan Rivera\n\nSKILLS\nPython, SQL\n\nEXPERIENCE\nData Analyst — Acme\n- Built dashboards\n\nEDUCATION\nB.S.\n';

function memory({ description = 'Requirements:\n- Tableau dashboards\nWe publish reporting every week for the whole operations team.', answers = [], existing = null } = {}) {
    const state = {
        resumes: [{
            username: 'sam', resume_text: RESUME_TEXT, original_filename: 'Sam.pdf', version: 3,
            file_bytes: Buffer.from(ORIGINAL_BYTES), content_type: 'application/pdf', content_hash: sha256Buffer(ORIGINAL_BYTES),
        }],
        versions: [],
        applications: existing ? [existing] : [],
        events: [],
        updates: [],
    };
    const pool = {
        state,
        query: async (sql, params) => {
            const s = String(sql);
            state.updates.push(s);
            if (/UPDATE resumes/i.test(s)) throw new Error('the uploaded resume must stay unchanged');
            if (s.includes('SELECT id, status, job_id FROM job_applications')) {
                return { rows: state.applications.filter(row => row.username === params[0] && row.job_id === params[1]) };
            }
            if (s.includes('FROM resumes WHERE')) return { rows: state.resumes.filter(row => row.username === params[0]) };
            if (s.includes("FROM resume_versions WHERE username=$1 AND version=$2 AND kind='upload'")) {
                return { rows: state.versions.filter(row => row.username === params[0] && row.version === params[1] && row.kind === 'upload').slice(-1) };
            }
            if (s.startsWith('INSERT INTO resume_versions')) {
                const row = {
                    id: state.versions.length + 1, username: params[0], version: params[1], resume_text: params[2],
                    original_filename: params[3], content_type: params[4], content_hash: params[5], file_bytes: params[6], kind: params[7],
                };
                state.versions.push(row);
                return { rows: [row] };
            }
            if (s.includes('FROM job_postings WHERE id=$1')) {
                if (params[0] !== 'job-1') return { rows: [] };
                return { rows: [{ id: 'job-1', title: 'Data Analyst', company: 'Northwind', description, apply_url: 'https://boards.example/1' }] };
            }
            if (s.includes('FROM job_postings WHERE id = ANY')) {
                return { rows: params[0].filter(id => id === 'job-1').map(id => ({ id, title: 'Data Analyst', company: 'Northwind', description })) };
            }
            if (s.includes('FROM job_answer_library')) return { rows: answers };
            if (s.startsWith('INSERT INTO job_applications')) {
                const row = {
                    id: state.applications.length + 10, username: params[0], job_id: params[1], status: params[2],
                    apply_mode: params[3], resume_version: params[4], resume_hash: params[5], resume_version_id: params[6],
                    batch_id: params[7], resume_filename: params[8], error: params[9],
                };
                state.applications.push(row);
                return { rows: [row] };
            }
            if (s.startsWith('UPDATE job_applications SET batch_id')) return { rows: [], rowCount: 1 };
            return { rows: [], rowCount: 0 };
        },
    };
    return { pool, state };
}

test('regular apply submits the stored file bytes unchanged', async () => {
    const { pool, state } = memory();
    const submitted = [];
    const result = await applyToJob({
        pool,
        recordApplicationEvent: async () => {},
        notifyUser: async () => {},
        submitApplication: async (id) => {
            const application = state.applications.find(row => row.id === id);
            const version = state.versions.find(row => row.id === application.resume_version_id);
            const attachment = resumeAttachment(version);
            const bytes = bytesOfAttachment(attachment);
            submitted.push(bytes);
            assert.equal(attachment.filename, 'Sam.pdf');
            assert.equal(attachment.contentType, 'application/pdf');
            assert.equal(attachment.sha256, sha256Buffer(ORIGINAL_BYTES));
            assert.equal(application.resume_hash, sha256Buffer(ORIGINAL_BYTES));
            assert.equal(application.apply_mode, 'regular');
            return { status: 'applied' };
        },
    }, { username: 'sam', jobId: 'job-1', mode: 'regular' });
    assert.equal(result.outcome, 'submitted');
    assert.equal(submitted.length, 1);
    assert.ok(submitted[0].equals(ORIGINAL_BYTES));
    assert.equal(state.resumes[0].resume_text, RESUME_TEXT);
    assert.ok(state.resumes[0].file_bytes.equals(ORIGINAL_BYTES));
    assert.equal(state.versions[0].kind, 'upload');
    assert.ok(!state.updates.some(sql => /tailor|rewrite|career-ops/i.test(sql)));
});

test('a posting with an unanswered question stops in Needs you and sends nothing', async () => {
    const { pool, state } = memory({ description: 'Tell us about a time you led a migration?\nRequirements:\n- SQL\nWe hire analysts for the reporting team every quarter.' });
    let submitted = 0;
    const result = await applyToJob({
        pool,
        recordApplicationEvent: async () => {},
        notifyUser: async () => {},
        submitApplication: async () => { submitted += 1; return { status: 'applied' }; },
    }, { username: 'sam', jobId: 'job-1', mode: 'regular' });
    assert.equal(result.outcome, 'needs_you');
    assert.equal(submitted, 0);
    assert.equal(state.applications[0].status, 'action_required');
    assert.match(state.applications[0].error, /Nothing was guessed/);
});

test('add skills changes only the skills section, keeps the original file, and drops unticked skills', async () => {
    const { pool, state } = memory();
    const submitted = [];
    const result = await applyToJob({
        pool,
        recordApplicationEvent: async () => {},
        notifyUser: async () => {},
        submitApplication: async (id) => {
            const application = state.applications.find(row => row.id === id);
            const version = state.versions.find(row => row.id === application.resume_version_id);
            submitted.push(bytesOfAttachment(resumeAttachment(version)));
            return { status: 'ready_to_submit' };
        },
    }, { username: 'sam', jobId: 'job-1', mode: 'add_skills', skills: ['Tableau'] });
    assert.equal(result.outcome, 'ready');
    const added = state.versions.find(row => row.kind === 'add_skills');
    assert.ok(added);
    assert.equal(state.resumes[0].resume_text, RESUME_TEXT);
    assert.ok(state.resumes[0].file_bytes.equals(ORIGINAL_BYTES));
    assert.ok(added.resume_text.startsWith(RESUME_TEXT.slice(0, RESUME_TEXT.indexOf('Python, SQL'))));
    assert.equal(added.resume_text.slice(added.resume_text.indexOf('\nEXPERIENCE')), RESUME_TEXT.slice(RESUME_TEXT.indexOf('\nEXPERIENCE')));
    assert.match(added.resume_text, /Python, SQL, Tableau/);
    assert.ok(!added.resume_text.includes('dbt'));
    assert.ok(submitted[0].equals(Buffer.from(added.resume_text, 'utf8')));
    assert.ok(!submitted[0].equals(ORIGINAL_BYTES));
    assert.equal(state.applications[0].resume_version_id, added.id);
});

test('a job already in the tracker is skipped', async () => {
    const { pool } = memory({ existing: { id: 4, username: 'sam', job_id: 'job-1', status: 'applied' } });
    let submitted = 0;
    const result = await applyToJob({
        pool, submitApplication: async () => { submitted += 1; return { status: 'applied' }; },
    }, { username: 'sam', jobId: 'job-1', mode: 'regular' });
    assert.equal(result.outcome, 'skipped');
    assert.equal(result.applicationId, 4);
    assert.equal(submitted, 0);
});

test('batch calls the per-job function once per job with the chosen mode', async () => {
    const seen = [];
    const { results } = await runBatch({
        jobIds: ['a', 'b', 'a', 'c'],
        mode: 'career_ops',
        applyToJob: async (args) => {
            seen.push(args);
            return { jobId: args.jobId, outcome: 'ready', status: 'ready_to_submit' };
        },
    });
    assert.deepEqual(seen.map(item => item.jobId), ['a', 'b', 'c']);
    assert.ok(seen.every(item => item.mode === 'career_ops' && item.skills === undefined));
    assert.equal(results.filter(item => item.outcome === 'skipped').length, 1);
    assert.equal(results.filter(item => item.outcome === 'ready').length, 3);
});

test('batch enforces the cap before any job is applied', async () => {
    let calls = 0;
    await assert.rejects(
        () => runBatch({
            jobIds: Array.from({ length: 26 }, (_, index) => `job-${index}`),
            mode: 'regular',
            applyToJob: async () => { calls += 1; return { outcome: 'ready' }; },
        }),
        error => error.statusCode === 400 && /25/.test(error.message)
    );
    assert.equal(calls, 0);
});

test('batch add skills passes only the ticked skills for each job', async () => {
    const seen = [];
    await runBatch({
        jobIds: ['job-1', 'job-2'],
        mode: 'add_skills',
        skillsByJob: { 'job-1': ['Tableau'], 'job-2': [] },
        applyToJob: async (args) => {
            seen.push(args);
            return { jobId: args.jobId, outcome: 'ready' };
        },
    });
    assert.deepEqual(seen[0], { jobId: 'job-1', mode: 'add_skills', skills: ['Tableau'] });
    assert.deepEqual(seen[1], { jobId: 'job-2', mode: 'add_skills', skills: [] });
});

test('career ops batch uses the career ops path and does not submit', async () => {
    const { pool } = memory();
    let submitted = 0;
    const started = [];
    const result = await applyToJob({
        pool,
        submitApplication: async () => { submitted += 1; return { status: 'applied' }; },
        startCareerOps: async (_username, jobId) => {
            started.push(jobId);
            return { application: { id: 8, status: 'needs_review', job_id: jobId } };
        },
    }, { username: 'sam', jobId: 'job-1', mode: 'career_ops', batchId: 'batch-1' });
    assert.deepEqual(started, ['job-1']);
    assert.equal(submitted, 0);
    assert.equal(result.outcome, 'needs_you');
    assert.equal(result.status, 'needs_review');
});
