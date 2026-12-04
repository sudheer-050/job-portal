'use strict';

const { checkLiveness } = require('../careerops/liveness');
const { classifyJobLink } = require('./links');

/**
 * Check a small batch of posting URLs. Public https only (checkLiveness refuses private addresses).
 * A redirect to the board homepage is stored as gone so the button will not use it.
 */
async function checkPostingLinks(pool, { limit = 8, fetchImpl, lookup } = {}) {
    const rows = await pool.query(
        `SELECT id, job_url, apply_url FROM job_postings
         WHERE active = true AND COALESCE(job_url, apply_url) IS NOT NULL
           AND (
             link_checked_at IS NULL
             OR link_checked_at < now() - interval '7 days'
             OR (link_status = 'unchecked' AND link_checked_at < now() - interval '1 day')
           )
         ORDER BY link_checked_at NULLS FIRST, first_seen_at
         LIMIT $1`,
        [limit]
    );
    const updates = [];
    for (const row of rows.rows) {
        const target = row.job_url || row.apply_url;
        let status = 'unchecked';
        let finalUrl = target;
        try {
            const result = await checkLiveness(target, { fetchImpl, lookup, timeoutMs: 8000 });
            finalUrl = result.url || target;
            const classified = classifyJobLink({ requestedUrl: target, finalUrl, status: result.status });
            if (classified === 'gone' || result.verdict === 'expired') status = 'gone';
            else if (classified === 'blocked' || result.status === 429) status = 'blocked';
            else if (result.verdict === 'active' && classified === 'ok') status = 'ok';
            else status = 'unchecked';
        } catch (_) {
            status = 'blocked';
        }
        await pool.query(
            `UPDATE job_postings SET link_status = $2, link_checked_at = now(), link_final_url = $3 WHERE id = $1`,
            [row.id, status, String(finalUrl || '').slice(0, 2000)]
        );
        updates.push({ id: row.id, status });
    }
    return updates;
}

function startLinkChecker(pool, { intervalMs = 10 * 60 * 1000, firstDelayMs = 20000 } = {}) {
    let running = false;
    const tick = async () => {
        if (running) return;
        running = true;
        try { await checkPostingLinks(pool); }
        catch (error) { console.warn('Link check failed:', error.message); }
        finally { running = false; }
    };
    const timer = setInterval(tick, intervalMs);
    timer.unref?.();
    const first = setTimeout(tick, firstDelayMs);
    first.unref?.();
    return () => { clearInterval(timer); clearTimeout(first); };
}

module.exports = { checkPostingLinks, startLinkChecker };
