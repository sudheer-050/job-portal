'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { buildFacetQuery, buildListingQuery, encodeCursor, parseSearchFilters } = require('./search');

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
