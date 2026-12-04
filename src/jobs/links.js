'use strict';

const BOARD_HOST = /(^|\.)(?:greenhouse\.io|lever\.co|ashbyhq\.com|workable\.com)$/i;
const HOME_SEGMENT = /^(careers?|jobs?|join|about|openings?)$/i;

function isBoardHomepage(value) {
    let url;
    try { url = new URL(String(value || '')); } catch (_) { return false; }
    const segments = url.pathname.split('/').filter(Boolean);
    if (segments.length === 0) return true;
    if (segments.length === 1 && HOME_SEGMENT.test(segments[0])) return true;
    if (segments.length === 1 && BOARD_HOST.test(url.hostname)) return true;
    return false;
}

function deriveJobPageUrl(value) {
    const url = String(value || '').trim();
    if (!/^https?:\/\//i.test(url)) return '';
    return url.replace(/\/(?:apply|application)\/?$/i, '');
}

/**
 * Decide whether a fetched posting URL still opens that job.
 * A redirect onto the board root, including Greenhouse `?error=true`, is `gone`
 * and must not be used as the button target.
 */
function classifyJobLink({ requestedUrl, finalUrl, status } = {}) {
    if (status === 404 || status === 410) return 'gone';
    if (status === 401 || status === 403 || status === 429) return 'blocked';
    if (!finalUrl) return 'unchecked';
    let finalHost = '';
    try { finalHost = new URL(finalUrl).hostname; } catch (_) { return 'unchecked'; }
    const errorHome = /[?&]error=true\b/i.test(finalUrl);
    const finalHome = isBoardHomepage(finalUrl);
    let requestedHome = true;
    let sameHost = false;
    try {
        const requested = new URL(requestedUrl || '');
        requestedHome = isBoardHomepage(requestedUrl);
        sameHost = requested.hostname === finalHost;
    } catch (_) { /* a missing requested URL cannot prove a redirect */ }
    if ((errorHome && finalHome) || (!requestedHome && finalHome && sameHost)) return 'gone';
    if (status && status >= 400) return 'unchecked';
    return 'ok';
}

function specificUrl(value) {
    const url = String(value || '').trim();
    if (!/^https?:\/\//i.test(url) || isBoardHomepage(url)) return '';
    return url;
}

/** Primary button: the job page, then a specific apply form. Never a board homepage. */
function selectButtonTarget({ jobUrl, applyUrl, linkStatus } = {}) {
    const page = specificUrl(jobUrl);
    const form = specificUrl(applyUrl);
    const pageGone = linkStatus === 'gone' || linkStatus === 'redirected_home';
    if (page && !pageGone) return { href: page, kind: 'job_page' };
    if (form && form !== page) return { href: form, kind: 'apply_form' };
    if (form && !pageGone) return { href: form, kind: 'job_page' };
    return { href: null, kind: null };
}

/** What to do with an empty-but-successful board fetch. The first one must not hide the company. */
function boardDeactivateDecision(previousStatus, fetchedCount) {
    if (fetchedCount > 0) return 'missing';
    if (previousStatus === 'empty') return 'all';
    return 'keep';
}

module.exports = {
    boardDeactivateDecision, classifyJobLink, deriveJobPageUrl, isBoardHomepage, selectButtonTarget, specificUrl,
};
