'use strict';

const { scoreJob, summarizeDescription, keyRequirements, sponsorshipDetail } = require('./core');
const { selectButtonTarget } = require('./links');

const ROLE_TYPES = new Set(['ba', 'bi', 'data', 'other']);
const WORKPLACES = new Set(['remote', 'hybrid', 'onsite', 'unknown']);
const SPONSORSHIP = new Set(['available', 'unavailable', 'unknown']);
const EMPLOYER_KINDS = new Set(['in_house', 'staffing', 'unknown']);
const SORTS = new Set(['new', 'salary', 'match', 'profile']);
const POSTED_DAYS = new Set(['1', '7', '14', '30']);

function cleanFilter(value, max = 80) {
    const text = String(value || '').trim().slice(0, max);
    return text || '';
}

function parseSearchFilters(query = {}) {
    const posted = POSTED_DAYS.has(String(query.posted || '')) ? String(query.posted) : '';
    const limit = Math.min(50, Math.max(1, Number(query.limit) || 25));
    return {
        q: cleanFilter(query.q, 120),
        roleType: ROLE_TYPES.has(query.roleType) ? query.roleType : '',
        location: cleanFilter(query.location, 80),
        workplace: WORKPLACES.has(query.workplace) ? query.workplace : '',
        sponsorship: SPONSORSHIP.has(query.sponsorship) ? query.sponsorship : '',
        company: cleanFilter(query.company, 80),
        posted,
        salaryMin: query.salaryMin === '' || query.salaryMin === undefined || query.salaryMin === null ? null : Number(query.salaryMin),
        salaryMax: query.salaryMax === '' || query.salaryMax === undefined || query.salaryMax === null ? null : Number(query.salaryMax),
        hasSalary: query.hasSalary === true || query.hasSalary === 'true' || query.hasSalary === '1',
        employerKind: EMPLOYER_KINDS.has(query.employerKind) ? query.employerKind : '',
        hideApplied: query.hideApplied === false || query.hideApplied === 'false' ? false : true,
        sort: SORTS.has(query.sort) ? query.sort : 'new',
        cursor: cleanFilter(query.cursor, 400),
        limit,
    };
}

function encodeCursor(payload) {
    return Buffer.from(JSON.stringify(payload)).toString('base64url');
}

function decodeCursor(value) {
    if (!value) return null;
    try {
        const parsed = JSON.parse(Buffer.from(value, 'base64url').toString('utf8'));
        if (!parsed || typeof parsed.id !== 'string') return null;
        return parsed;
    } catch (_) {
        return null;
    }
}

function push(params, value) {
    params.push(value);
    return `$${params.length}`;
}

function sharedWhere(filters, params, username, { skip = {} } = {}) {
    const where = ['p.active = true'];
    if (filters.q && !skip.q) {
        const query = push(params, filters.q);
        where.push(`p.search_tsv @@ plainto_tsquery('simple', ${query})`);
    }
    if (filters.roleType && !skip.roleType) where.push(`p.role_type = ${push(params, filters.roleType)}`);
    if (filters.workplace && !skip.workplace) where.push(`p.workplace_type = ${push(params, filters.workplace)}`);
    if (filters.sponsorship && !skip.sponsorship) where.push(`COALESCE(p.sponsorship_status, 'unknown') = ${push(params, filters.sponsorship)}`);
    if (filters.employerKind && !skip.employerKind) where.push(`COALESCE(p.employer_kind, 'unknown') = ${push(params, filters.employerKind)}`);
    if (filters.company && !skip.company) where.push(`p.company ILIKE ${push(params, `%${filters.company}%`)}`);
    if (filters.location && !skip.location) where.push(`COALESCE(p.location, '') ILIKE ${push(params, `%${filters.location}%`)}`);
    if (filters.posted && !skip.posted) {
        where.push(`COALESCE(p.posted_at, p.first_seen_at) >= now() - (${push(params, Number(filters.posted))} * interval '1 day')`);
    }
    if (filters.hasSalary) where.push('(p.salary_min IS NOT NULL OR p.salary_max IS NOT NULL)');
    if (Number.isFinite(filters.salaryMin)) where.push(`COALESCE(p.salary_max, p.salary_min) >= ${push(params, Math.round(filters.salaryMin))}`);
    if (Number.isFinite(filters.salaryMax)) where.push(`COALESCE(p.salary_min, p.salary_max) <= ${push(params, Math.round(filters.salaryMax))}`);
    const user = push(params, username);
    where.push(`NOT EXISTS (SELECT 1 FROM job_hidden_jobs h WHERE h.username = ${user} AND h.job_id = p.id)`);
    if (filters.hideApplied) {
        const userApplied = push(params, username);
        where.push(`NOT EXISTS (SELECT 1 FROM job_applications a WHERE a.username = ${userApplied} AND a.job_id = p.id AND a.status = 'applied')`);
    }
    return where;
}

function orderAndKeyset(filters, params, where) {
    const cursor = decodeCursor(filters.cursor);
    if (filters.sort === 'salary') {
        if (cursor && Number.isFinite(cursor.y)) {
            const salary = push(params, cursor.y);
            const id = push(params, cursor.id);
            where.push(`(COALESCE(p.salary_max, p.salary_min, 0), p.id) < (${salary}::int, ${id})`);
        }
        return 'ORDER BY COALESCE(p.salary_max, p.salary_min, 0) DESC, p.id DESC';
    }
    if (cursor && cursor.t && cursor.id && filters.sort !== 'match') {
        const at = push(params, cursor.t);
        const id = push(params, cursor.id);
        where.push(`(COALESCE(p.posted_at, p.first_seen_at), p.id) < (${at}::timestamptz, ${id})`);
    }
    return 'ORDER BY COALESCE(p.posted_at, p.first_seen_at) DESC, p.id DESC';
}

const LIST_COLUMNS = `p.id, p.source, p.title, p.company, p.location, p.salary_min, p.salary_max, p.workplace_type,
    p.description, p.job_url, p.apply_url, p.canonical_key, p.posted_at, p.first_seen_at, p.link_status, p.link_checked_at,
    p.sponsorship_status, p.sponsorship_excerpt, p.employer_kind, p.role_type`;

function buildListingQuery(filters, username) {
    const params = [];
    const where = sharedWhere(filters, params, username);
    // Profile match is scored across every row the filters leave, then paginated in memory.
    if (filters.sort === 'profile') {
        const sql = `SELECT ${LIST_COLUMNS} FROM job_postings p WHERE ${where.join(' AND ')}`;
        return { sql, params };
    }
    const order = orderAndKeyset(filters, params, where);
    const limit = push(params, filters.sort === 'match' ? Math.min(400, Math.max(filters.limit, 150)) : filters.limit + 1);
    const sql = `SELECT ${LIST_COLUMNS} FROM job_postings p WHERE ${where.join(' AND ')} ${order} LIMIT ${limit}`;
    return { sql, params };
}

function buildFacetQuery(filters, username) {
    const params = [];
    const where = sharedWhere(filters, params, username, { roleType: true, workplace: true, sponsorship: true, employerKind: true });
    const sql = `SELECT
        count(*)::int AS total,
        count(*) FILTER (WHERE p.role_type = 'ba')::int AS role_ba,
        count(*) FILTER (WHERE p.role_type = 'bi')::int AS role_bi,
        count(*) FILTER (WHERE p.role_type = 'data')::int AS role_data,
        count(*) FILTER (WHERE p.role_type = 'other')::int AS role_other,
        count(*) FILTER (WHERE p.workplace_type = 'remote')::int AS workplace_remote,
        count(*) FILTER (WHERE p.workplace_type = 'hybrid')::int AS workplace_hybrid,
        count(*) FILTER (WHERE p.workplace_type = 'onsite')::int AS workplace_onsite,
        count(*) FILTER (WHERE p.workplace_type = 'unknown')::int AS workplace_unknown,
        count(*) FILTER (WHERE COALESCE(p.sponsorship_status, 'unknown') = 'available')::int AS sponsor_available,
        count(*) FILTER (WHERE COALESCE(p.sponsorship_status, 'unknown') = 'unavailable')::int AS sponsor_unavailable,
        count(*) FILTER (WHERE COALESCE(p.sponsorship_status, 'unknown') = 'unknown')::int AS sponsor_unknown,
        count(*) FILTER (WHERE COALESCE(p.employer_kind, 'unknown') = 'in_house')::int AS employer_in_house,
        count(*) FILTER (WHERE COALESCE(p.employer_kind, 'unknown') = 'staffing')::int AS employer_staffing
        FROM job_postings p WHERE ${where.join(' AND ')}`;
    return { sql, params };
}

function presentJob(row, scored) {
    const button = selectButtonTarget({
        jobUrl: row.job_url, applyUrl: row.apply_url, linkStatus: row.link_status,
    });
    const sponsorship = row.sponsorship_status
        ? { status: row.sponsorship_status, excerpt: row.sponsorship_excerpt || '' }
        : sponsorshipDetail(row.description);
    return {
        id: row.id,
        source: row.source,
        title: row.title,
        company: row.company,
        location: row.location,
        salaryMin: row.salary_min,
        salaryMax: row.salary_max,
        workplaceType: row.workplace_type,
        remote: row.workplace_type === 'remote',
        jobUrl: row.job_url || null,
        applyUrl: row.apply_url,
        buttonUrl: button.href,
        buttonKind: button.kind,
        linkStatus: row.link_status || 'unchecked',
        linkCheckedAt: row.link_checked_at || null,
        postedAt: row.posted_at,
        firstSeenAt: row.first_seen_at,
        sponsorshipStatus: sponsorship.status,
        sponsorshipExcerpt: sponsorship.excerpt || null,
        employerKind: row.employer_kind || 'unknown',
        roleType: row.role_type || 'other',
        summary: summarizeDescription(row.description),
        requirements: keyRequirements(row.description),
        matchScore: scored.matchScore,
        matchScored: scored.matchScore != null,
        matchReasons: (scored.matchReasons || []).slice(0, 3),
        matchCategory: scored.matchCategory,
        preferenceMismatches: scored.preferenceMismatches || [],
        saved: Boolean(row.saved),
        isNew: Boolean(row.is_new),
        application: row.application_status ? { status: row.application_status, appliedAt: row.applied_at } : null,
    };
}

function compareProfile(a, b) {
    const aScore = a.scored?.score;
    const bScore = b.scored?.score;
    const aMissing = aScore == null;
    const bMissing = bScore == null;
    if (aMissing !== bMissing) return aMissing ? 1 : -1;
    if (!aMissing && aScore !== bScore) return bScore - aScore;
    const aTime = new Date(a.sortAt || 0).getTime();
    const bTime = new Date(b.sortAt || 0).getTime();
    if (aTime !== bTime) return bTime - aTime;
    if (a.row.id === b.row.id) return 0;
    return a.row.id < b.row.id ? 1 : -1;
}

function isAfterProfile(item, cursor) {
    const cursorItem = {
        scored: { score: cursor.u ? null : cursor.m },
        sortAt: cursor.t,
        row: { id: cursor.id },
    };
    return compareProfile(cursorItem, item) < 0;
}

function bestScore(preferences, resumeText, job) {
    let best = null;
    for (const preference of preferences) {
        const result = scoreJob(preference, resumeText, job);
        if (!best || result.score > best.score) best = result;
    }
    return best || { score: 0, reasons: [], preferenceMismatches: [], isFullMatch: false };
}

async function searchPostings(pool, { username, filters, preferences, resumeText }) {
    const parsed = filters;
    const listing = buildListingQuery(parsed, username);
    const facets = buildFacetQuery(parsed, username);
    const [rowsResult, facetResult, savedResult] = await Promise.all([
        pool.query(listing.sql, listing.params),
        pool.query(facets.sql, facets.params),
        pool.query('SELECT job_id FROM job_saved_jobs WHERE username = $1', [username]),
    ]);
    const saved = new Set(savedResult.rows.map(row => row.job_id));
    const freshAfter = Date.now() - 3 * 24 * 60 * 60 * 1000;
    const resumeOnFile = Boolean(String(resumeText || '').trim());
    let rows = rowsResult.rows.map(row => {
        const job = {
            title: row.title, description: row.description || '', location: row.location,
            workplaceType: row.workplace_type, remote: row.workplace_type === 'remote',
            salaryMin: row.salary_min, salaryMax: row.salary_max, postedAt: row.posted_at,
            company: row.company, metadata: {},
        };
        const scored = parsed.sort === 'profile' && !resumeOnFile
            ? { score: null, reasons: [], isFullMatch: false, preferenceMismatches: [] }
            : bestScore(preferences, resumeText, job);
        row.saved = saved.has(row.id);
        row.is_new = [row.first_seen_at, row.posted_at].some(value => value && new Date(value).getTime() >= freshAfter);
        return { row, scored, sortAt: row.posted_at || row.first_seen_at, salarySort: row.salary_max || row.salary_min || 0 };
    });
    if (parsed.sort === 'match') {
        rows.sort((a, b) => b.scored.score - a.scored.score || new Date(b.sortAt || 0) - new Date(a.sortAt || 0));
        const cursor = decodeCursor(parsed.cursor);
        if (cursor && Number.isFinite(cursor.m)) {
            rows = rows.filter(item => item.scored.score < cursor.m || (item.scored.score === cursor.m && item.row.id < cursor.id));
        }
    }
    if (parsed.sort === 'profile') {
        rows.sort(compareProfile);
        const cursor = decodeCursor(parsed.cursor);
        if (cursor && cursor.id) rows = rows.filter(item => isAfterProfile(item, cursor));
    }
    const pageSize = parsed.limit;
    const page = rows.slice(0, pageSize);
    const hasMore = rows.length > pageSize;
    if (page.length) {
        const apps = await pool.query(
            'SELECT job_id, status, applied_at FROM job_applications WHERE username = $1 AND job_id = ANY($2::text[])',
            [username, page.map(item => item.row.id)]
        );
        const byId = new Map(apps.rows.map(row => [row.job_id, row]));
        for (const item of page) {
            const app = byId.get(item.row.id);
            if (app) { item.row.application_status = app.status; item.row.applied_at = app.applied_at; }
        }
    }
    const last = page[page.length - 1];
    const nextCursor = hasMore && last ? encodeCursor({
        id: last.row.id,
        t: last.sortAt ? new Date(last.sortAt).toISOString() : null,
        y: last.salarySort,
        m: last.scored.score,
        u: last.scored.score == null ? 1 : 0,
    }) : null;
    return {
        resumeOnFile,
        jobs: page.map(item => presentJob(item.row, {
            matchScore: item.scored.score,
            matchReasons: item.scored.reasons,
            matchCategory: item.scored.isFullMatch ? 'full' : 'recommended',
            preferenceMismatches: item.scored.preferenceMismatches,
        })),
        nextCursor,
        facets: facetResult.rows[0] || {},
        sort: parsed.sort,
    };
}

module.exports = {
    buildFacetQuery, buildListingQuery, compareProfile, decodeCursor, encodeCursor, parseSearchFilters, presentJob, searchPostings, sharedWhere,
};
