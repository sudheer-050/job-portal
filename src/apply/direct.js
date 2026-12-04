'use strict';

// Direct apply modes. Career Ops stays on its own path. Regular resume sends the stored file
// bytes unchanged. Add skills appends confirmed skills and stores a new resume version, leaving
// the uploaded original where it is. Nothing here rewrites, trims, or fact-checks the file.

const crypto = require('node:crypto');
const { appendSkills, missingSkills, skillsToAdd } = require('./skillsAppend');

const BATCH_CAP = 25;
const MODES = ['career_ops', 'regular', 'add_skills'];

function httpError(code, message, extra) {
    return Object.assign(new Error(message), { statusCode: code, ...(extra || {}) });
}

function sha256Buffer(bytes) {
    return crypto.createHash('sha256').update(bytes).digest('hex');
}

function asBuffer(value) {
    if (!value) return null;
    if (Buffer.isBuffer(value)) return value;
    return Buffer.from(value);
}

function resumeAttachment(row) {
    const bytes = asBuffer(row.file_bytes);
    if (!bytes) return null;
    return {
        filename: row.original_filename || 'resume',
        contentType: row.content_type || 'application/octet-stream',
        sha256: row.content_hash || sha256Buffer(bytes),
        base64: bytes.toString('base64'),
    };
}

function bytesOfAttachment(attachment) {
    return Buffer.from(String(attachment?.base64 || ''), 'base64');
}

function outcomeOfStatus(status) {
    if (status === 'applied') return 'submitted';
    if (status === 'ready_to_submit') return 'ready';
    if (status === 'action_required' || status === 'needs_review') return 'needs_you';
    if (status === 'tailoring' || status === 'verifying' || status === 'submitting') return 'preparing';
    return 'failed';
}

function allowsCareerOpsRewrite(row) {
    return row?.apply_mode !== 'regular' && row?.apply_mode !== 'add_skills';
}

/** Questions the posting asks that no approved answer covers. Nothing is filled in. */
function unansweredQuestions(description, answers) {
    const approved = (answers || []).filter(item => item.approved_for_auto_apply || item.approvedForAutoApply);
    const questions = [];
    const parts = String(description || '').split(/\n+|(?<=\?)\s+/);
    for (const part of parts) {
        const question = part.replace(/\s+/g, ' ').trim();
        if (!question.includes('?') || question.length < 12 || question.length > 400) continue;
        const covered = approved.some(item => {
            const known = String(item.question || '').toLowerCase();
            const asked = question.toLowerCase();
            return known && (asked.includes(known) || known.includes(asked.slice(0, 80)));
        });
        if (!covered) questions.push(question.slice(0, 240));
        if (questions.length >= 8) break;
    }
    return questions;
}

function normalizeSelection(jobIds) {
    const unique = [];
    const skipped = [];
    const seen = new Set();
    for (const raw of Array.isArray(jobIds) ? jobIds : []) {
        const jobId = String(raw || '').trim();
        if (!jobId) continue;
        if (seen.has(jobId)) {
            skipped.push({ jobId, outcome: 'skipped', detail: 'Already selected in this batch.' });
            continue;
        }
        seen.add(jobId);
        unique.push(jobId);
    }
    return { unique, skipped };
}

async function runBatch({ jobIds, mode, skillsByJob = {}, applyToJob, cap = BATCH_CAP, onResult } = {}) {
    if (!MODES.includes(mode)) throw httpError(400, 'Choose Career Ops, Regular resume, or Add skills.');
    if (typeof applyToJob !== 'function') throw httpError(500, 'Apply is not available.');
    const { unique, skipped } = normalizeSelection(jobIds);
    if (!unique.length) throw httpError(400, 'Select at least one job.');
    if (unique.length > cap) throw httpError(400, `Select at most ${cap} jobs at a time.`);
    const results = [];
    for (const item of skipped) {
        results.push(item);
        if (onResult) await onResult(item);
    }
    for (const jobId of unique) {
        const skills = mode === 'add_skills' ? (skillsByJob[jobId] || []) : undefined;
        let result;
        try {
            result = await applyToJob({ jobId, mode, skills });
            if (!result || !result.outcome) result = { jobId, outcome: 'failed', detail: 'Apply did not report an outcome.' };
            result.jobId = result.jobId || jobId;
        } catch (error) {
            result = { jobId, outcome: 'failed', detail: error.message || 'Apply failed.' };
        }
        results.push(result);
        if (onResult) await onResult(result);
    }
    return { results };
}

async function loadResume(pool, username) {
    const result = await pool.query(
        `SELECT username, resume_text, original_filename, version, file_bytes, content_type, content_hash
         FROM resumes WHERE username=$1`,
        [username]
    );
    return result.rows[0] || null;
}

async function ensureUploadSnapshot(pool, resume) {
    if (!resume) return null;
    const existing = await pool.query(
        `SELECT id, username, version, resume_text, original_filename, content_type, content_hash, file_bytes, kind
         FROM resume_versions WHERE username=$1 AND version=$2 AND kind='upload' ORDER BY id DESC LIMIT 1`,
        [resume.username, resume.version]
    );
    if (existing.rows[0]) return existing.rows[0];
    const inserted = await pool.query(
        `INSERT INTO resume_versions (username, version, resume_text, original_filename, content_type, content_hash, file_bytes, kind)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8)
         RETURNING id, username, version, resume_text, original_filename, content_type, content_hash, file_bytes, kind`,
        [resume.username, resume.version, resume.resume_text, resume.original_filename, resume.content_type, resume.content_hash, resume.file_bytes, 'upload']
    );
    return inserted.rows[0];
}

async function insertVersion(pool, row) {
    const inserted = await pool.query(
        `INSERT INTO resume_versions (username, version, resume_text, original_filename, content_type, content_hash, file_bytes, kind)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8)
         RETURNING id, username, version, resume_text, original_filename, content_type, content_hash, file_bytes, kind`,
        [row.username, row.version, row.resume_text, row.original_filename, row.content_type, row.content_hash, row.file_bytes, row.kind]
    );
    return inserted.rows[0];
}

function mapStoredOutcome(application, detail) {
    return {
        jobId: application.job_id,
        outcome: outcomeOfStatus(application.status),
        applicationId: application.id,
        status: application.status,
        detail: detail || application.error || null,
    };
}

async function applyStored(ctx, { username, jobId, mode, skills, batchId }) {
    const { pool } = ctx;
    const existing = await pool.query(
        'SELECT id, status, job_id FROM job_applications WHERE username=$1 AND job_id=$2',
        [username, jobId]
    );
    if (existing.rows.length) {
        return {
            jobId, outcome: 'skipped', applicationId: existing.rows[0].id, status: existing.rows[0].status,
            detail: 'Already in your application tracker.',
        };
    }
    const resume = await loadResume(pool, username);
    if (!resume || !String(resume.resume_text || '').trim()) throw httpError(400, 'Upload your resume first.');
    if (mode === 'regular' && !asBuffer(resume.file_bytes)) throw httpError(400, 'Upload a resume file first.');
    const posting = await pool.query('SELECT id, title, company, description, apply_url FROM job_postings WHERE id=$1 AND active=true', [jobId]);
    if (!posting.rows.length) throw httpError(404, 'That job is no longer available.');
    const job = posting.rows[0];
    const answers = await pool.query(
        'SELECT question, answer, approved_for_auto_apply FROM job_answer_library WHERE username=$1 AND approved_for_auto_apply=true',
        [username]
    );
    const questions = unansweredQuestions(job.description, answers.rows);
    let version = await ensureUploadSnapshot(pool, resume);
    if (mode === 'add_skills') {
        const found = missingSkills({ resumeText: resume.resume_text, jobText: `${job.title}\n${job.description || ''}` });
        const chosen = skillsToAdd(found.missing, skills);
        const appended = appendSkills(resume.resume_text, chosen);
        const textBytes = Buffer.from(appended.text, 'utf8');
        const baseName = resume.original_filename ? resume.original_filename.replace(/\.pdf$/i, '') : 'resume';
        version = await insertVersion(pool, {
            username, version: resume.version, resume_text: appended.text,
            original_filename: `${baseName}-skills.txt`, content_type: 'text/plain; charset=utf-8',
            content_hash: sha256Buffer(textBytes), file_bytes: textBytes, kind: 'add_skills',
        });
    }
    const bytes = asBuffer(version.file_bytes);
    const hash = version.content_hash || (bytes ? sha256Buffer(bytes) : null);
    const blocked = questions.length > 0;
    const status = blocked ? 'action_required' : 'ready_to_submit';
    const error = blocked
        ? 'This posting asks questions the portal does not have an approved answer for. Nothing was guessed.'
        : null;
    const notes = JSON.stringify({
        source: 'stored-resume', mode, resumeVersionId: version.id, resumeHash: hash, filename: version.original_filename,
    });
    let inserted;
    try {
        inserted = await pool.query(
            `INSERT INTO job_applications (username, job_id, status, requires_login, apply_mode, resume_version, resume_hash,
                resume_version_id, batch_id, resume_filename, error, quality_notes)
             VALUES ($1,$2,$3,false,$4,$5,$6,$7,$8,$9,$10,$11)
             RETURNING id, job_id, status, error`,
            [username, jobId, status, mode, version.version, hash, version.id, batchId || null, version.original_filename, error, notes]
        );
    } catch (error_) {
        if (error_.code === '23505') {
            return { jobId, outcome: 'skipped', detail: 'Already in your application tracker.' };
        }
        throw error_;
    }
    const application = inserted.rows[0];
    if (ctx.recordApplicationEvent) {
        await ctx.recordApplicationEvent(application.id, 'created', mode === 'regular'
            ? `Using uploaded resume ${version.original_filename} unchanged (${hash}).`
            : `Using a new resume version with only confirmed skills appended (${hash}).`);
    }
    if (blocked) {
        if (ctx.notifyUser) {
            await ctx.notifyUser(username, 'action_required', `Action needed for ${job.title}`, error, job.apply_url || '/jobs#applications');
        }
        return mapStoredOutcome(application, error);
    }
    if (!ctx.submitApplication) return mapStoredOutcome(application);
    try {
        const outcome = await ctx.submitApplication(application.id, username);
        return {
            jobId, outcome: outcomeOfStatus(outcome.status), applicationId: application.id, status: outcome.status, detail: null,
        };
    } catch (error_) {
        return {
            jobId, outcome: 'needs_you', applicationId: application.id, status: 'needs_review', detail: error_.message,
        };
    }
}

async function applyToJob(ctx, { username, jobId, mode, skills, batchId }) {
    if (!MODES.includes(mode)) throw httpError(400, 'Choose Career Ops, Regular resume, or Add skills.');
    if (mode === 'career_ops') {
        try {
            const prepared = await ctx.startCareerOps(username, jobId, { batchId });
            const application = prepared.application || prepared;
            if (batchId && application?.id) {
                await ctx.pool.query('UPDATE job_applications SET batch_id=$3 WHERE id=$1 AND username=$2 AND batch_id IS NULL', [application.id, username, batchId]);
            }
            return {
                jobId, outcome: outcomeOfStatus(application.status), applicationId: application.id, status: application.status, detail: null,
            };
        } catch (error) {
            if (error.statusCode === 409) {
                return { jobId, outcome: 'skipped', applicationId: error.application?.id, detail: error.message };
            }
            if (error.statusCode) return { jobId, outcome: 'failed', detail: error.message };
            throw error;
        }
    }
    return applyStored(ctx, { username, jobId, mode, skills, batchId });
}

async function previewMissingSkills(pool, username, jobIds) {
    const { unique } = normalizeSelection(jobIds);
    if (!unique.length) throw httpError(400, 'Select at least one job.');
    if (unique.length > BATCH_CAP) throw httpError(400, `Select at most ${BATCH_CAP} jobs at a time.`);
    const resume = await loadResume(pool, username);
    if (!resume || !String(resume.resume_text || '').trim()) throw httpError(400, 'Upload your resume first.');
    const jobs = (await pool.query(
        'SELECT id, title, company, description FROM job_postings WHERE id = ANY($1::text[]) AND active=true',
        [unique]
    )).rows;
    const byId = new Map(jobs.map(job => [job.id, job]));
    return {
        filename: resume.original_filename || null,
        hasFile: Boolean(asBuffer(resume.file_bytes)),
        jobs: unique.map(id => {
            const job = byId.get(id);
            if (!job) return { jobId: id, title: '', company: '', missing: [], error: 'That job is no longer available.' };
            const found = missingSkills({ resumeText: resume.resume_text, jobText: `${job.title}\n${job.description || ''}` });
            return { jobId: id, title: job.title, company: job.company, missing: found.missing, hasSkillsSection: found.hasSkillsSection };
        }),
    };
}

module.exports = {
    BATCH_CAP, MODES, allowsCareerOpsRewrite, applyToJob, asBuffer, bytesOfAttachment, httpError,
    normalizeSelection, outcomeOfStatus, previewMissingSkills, resumeAttachment, runBatch, sha256Buffer,
    unansweredQuestions,
};
