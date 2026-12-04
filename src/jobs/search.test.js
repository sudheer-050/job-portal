'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { buildFacetQuery, buildListingQuery, compareProfile, encodeCursor, parseSearchFilters, searchPostings } = require('./search');

test('search filters stay inside the allow-list and default to hiding applied jobs', () => {
    const filters = parseSearchFilters({ q: '  analyst ', roleType: 'bi', workplace: 'remote', sponsorship: 'nope', posted: '7', hideApplied: 'false', sort: 'match', limit: '500' });
    assert.equal(filters.q, 'analyst');
    assert.equal(filters.roleType, 'bi');
    assert.equal(filters.workplace, 'remote');
    assert.equal(filters.sponsorship, '');
    assert.equal(filters.posted, '7');
    assert.equal(filters.hideApplied, false);
    assert.equal(filters.sort, 'match');
    assert.equal(filters.limit, 50);
});

test('the listing query uses the text index, a keyset, and no distinct scan', () => {
    const filters = parseSearchFilters({ q: 'sql', sponsorship: 'available', workplace: 'remote', company: 'Northwind' });
    filters.cursor = encodeCursor({ id: 'greenhouse:1', t: '2026-11-01T00:00:00.000Z' });
    const listing = buildListingQuery(filters, 'sam');
    assert.match(listing.sql, /search_tsv @@ plainto_tsquery/);
    assert.match(listing.sql, /company ILIKE/);
    assert.match(listing.sql, /sponsorship_status/);
    assert.match(listing.sql, /workplace_type/);
    assert.match(listing.sql, /COALESCE\(p\.posted_at, p\.first_seen_at\), p\.id\) </);
    assert.doesNotMatch(listing.sql, /DISTINCT/i);
    const facets = buildFacetQuery(filters, 'sam');
    assert.match(facets.sql, /FILTER \(WHERE COALESCE\(p\.sponsorship_status/);
    assert.doesNotMatch(facets.sql, /sponsorship_status = /);
});

test('the default sort stays newest', () => {
    assert.equal(parseSearchFilters({}).sort, 'new');
    assert.equal(parseSearchFilters({ sort: 'nope' }).sort, 'new');
    assert.equal(parseSearchFilters({ sort: 'profile' }).sort, 'profile');
});

test('profile sort orders by score, keeps ties stable, and leaves unscored jobs last', () => {
    const older = { scored: { score: 80 }, sortAt: '2026-01-01T00:00:00.000Z', row: { id: 'b' } };
    const newer = { scored: { score: 40 }, sortAt: '2026-06-01T00:00:00.000Z', row: { id: 'a' } };
    const tieLowId = { scored: { score: 80 }, sortAt: '2026-01-01T00:00:00.000Z', row: { id: 'c' } };
    const unscored = { scored: { score: null }, sortAt: '2026-12-01T00:00:00.000Z', row: { id: 'z' } };
    const ordered = [newer, unscored, tieLowId, older].sort(compareProfile);
    assert.deepEqual(ordered.map(item => item.row.id), ['c', 'b', 'a', 'z']);
});

function posting(id, title, description, posted) {
    return {
        id, source: 'manual', title, company: 'Acme', location: 'Remote', salary_min: null, salary_max: null,
        workplace_type: 'remote', description, job_url: null, apply_url: `https://example.com/${id}`, canonical_key: id,
        posted_at: posted, first_seen_at: posted, link_status: 'ok', link_checked_at: null,
        sponsorship_status: 'unknown', sponsorship_excerpt: null, employer_kind: 'in_house', role_type: 'data',
    };
}

function listingPool(rows) {
    return {
        query: async sql => {
            const text = String(sql);
            if (text.includes('FROM job_postings')) return { rows };
            if (text.includes('job_saved_jobs')) return { rows: [] };
            if (text.includes('count(*)')) return { rows: [{ total: rows.length }] };
            if (text.includes('job_applications')) return { rows: [] };
            return { rows: [] };
        },
    };
}

const PREFERENCES = [{ role: 'Data Analyst', skills: 'SQL, Tableau', remote_pref: 'any', education_level: 'any', employment_type: 'any', sponsorship: 'any' }];

test('profile sort uses the full filtered set, then paginates, and default order does not', async () => {
    const strongOld = posting('strong', 'Data Analyst', 'Requirements: SQL and Tableau dashboards for weekly reporting across the company.', '2026-01-01T00:00:00.000Z');
    const weakNew = posting('weak', 'Accountant', 'We need someone to file invoices and answer the phone at the front desk each day.', '2026-11-01T00:00:00.000Z');
    const mid = posting('mid', 'Data Analyst', 'A reporting role. Some spreadsheet work, no tools named.', '2026-06-01T00:00:00.000Z');
    const rows = [weakNew, mid, strongOld];
    const pool = listingPool(rows);
    const filters = parseSearchFilters({ sort: 'profile', workplace: 'remote', limit: '1' });
    const listing = buildListingQuery(filters, 'sam');
    assert.match(listing.sql, /workplace_type/);
    assert.doesNotMatch(listing.sql, /LIMIT/);
    assert.doesNotMatch(listing.sql, /posted_at, p.first_seen_at\), p.id\) </);
    const first = await searchPostings(pool, { username: 'sam', filters, preferences: PREFERENCES, resumeText: 'SQL Tableau dashboards and Python' });
    assert.equal(first.jobs[0].id, 'strong');
    assert.equal(first.jobs[0].matchScored, true);
    assert.equal(first.resumeOnFile, true);
    const second = await searchPostings(pool, { username: 'sam', filters: { ...filters, cursor: first.nextCursor }, preferences: PREFERENCES, resumeText: 'SQL Tableau dashboards and Python' });
    assert.notEqual(second.jobs[0].id, 'strong');
    const rest = [second];
    let cursor = second.nextCursor;
    while (cursor) {
        const page = await searchPostings(pool, { username: 'sam', filters: { ...filters, cursor }, preferences: PREFERENCES, resumeText: 'SQL Tableau dashboards and Python' });
        rest.push(page);
        cursor = page.nextCursor;
    }
    const ids = [first.jobs[0].id, ...rest.flatMap(page => page.jobs.map(job => job.id))];
    assert.deepEqual(ids, ['strong', 'mid', 'weak']);
    const untouched = await searchPostings(pool, { username: 'sam', filters: parseSearchFilters({ limit: '10' }), preferences: PREFERENCES, resumeText: 'SQL Tableau dashboards and Python' });
    assert.deepEqual(untouched.jobs.map(job => job.id), ['weak', 'mid', 'strong']);
});

test('without a resume, profile sort leaves every job unscored at the bottom in posted order', async () => {
    const older = posting('older', 'Data Analyst', 'SQL Tableau Python reporting for the finance team each week.', '2026-01-01T00:00:00.000Z');
    const newer = posting('newer', 'Receptionist', 'Answer phones and greet visitors at the front desk all day.', '2026-11-01T00:00:00.000Z');
    const result = await searchPostings(listingPool([older, newer]), {
        username: 'sam', filters: parseSearchFilters({ sort: 'profile' }), preferences: PREFERENCES, resumeText: '   ',
    });
    assert.equal(result.resumeOnFile, false);
    assert.deepEqual(result.jobs.map(job => job.id), ['newer', 'older']);
    assert.ok(result.jobs.every(job => job.matchScored === false));
});
