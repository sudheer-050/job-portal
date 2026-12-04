'use strict';

const crypto = require('node:crypto');
const path = require('path');
const express = require('express');
const { Pool } = require('pg');
const bcrypt = require('bcryptjs');
const jwt = require('jsonwebtoken');
const cookieParser = require('cookie-parser');
const { rateLimit } = require('express-rate-limit');
const multer = require('multer');
const pdfParse = require('pdf-parse');
const { createJobService } = require('./jobs/service');
const { parseSearchFilters, searchPostings } = require('./jobs/search');
const { startLinkChecker } = require('./jobs/linkcheck');
const { registerCareerOps, pastedJob } = require('./careerops/routes');
const {
    BATCH_CAP, allowsCareerOpsRewrite, applyToJob, resumeAttachment, runBatch, sha256Buffer,
    previewMissingSkills,
} = require('./apply/direct');
const { registerPasswordReset } = require('./auth/passwordReset');
const { registerProfileSources } = require('./profile/routes');
const { version: APP_VERSION } = require('../package.json');

const PORT = Number(process.env.PORT || 3000);
const JWT_SECRET = process.env.JWT_SECRET || (process.env.NODE_ENV === 'production' ? null : 'development-only-secret-change-me');
const HAGENT_URL = String(process.env.HAGENT_URL || '').replace(/\/$/, '');
const HAGENT_TOKEN = process.env.HAGENT_TOKEN || '';
const HAGENT_PROJECT_ID = process.env.HAGENT_PROJECT_ID || '';
const HAGENT_RECRUITER_AGENT_ID = process.env.HAGENT_RECRUITER_AGENT_ID || '';
const HAGENT_REVIEWER_AGENT_ID = process.env.HAGENT_REVIEWER_AGENT_ID || '';
const SUBMISSION_RUNNER_URL = String(process.env.SUBMISSION_RUNNER_URL || '').replace(/\/$/, '');
const SUBMISSION_RUNNER_TOKEN = process.env.SUBMISSION_RUNNER_TOKEN || '';
if (!JWT_SECRET) throw new Error('JWT_SECRET is required in production.');
if (!process.env.DATABASE_URL) throw new Error('DATABASE_URL is required.');

const { createPageSender } = require('./pages');
// A new id on every start, so the first request after a deploy already carries fresh script and stylesheet links.
const BUILD_ID = `${require('../package.json').version}-${Date.now().toString(36)}`;
const sendPage = createPageSender({ publicDir: path.join(__dirname, '..', 'public'), build: BUILD_ID });

const app = express();
app.locals.sendPage = sendPage;
app.set('trust proxy', Number(process.env.TRUST_PROXY_HOPS || 1));
app.use(require('./canonical-https'));
app.use(express.json({ limit: '1mb' }));
app.use(cookieParser());
app.use(express.static(path.join(__dirname, '..', 'public'), { index: false }));
// Production routes only /jobs* and /api/jobs/* to this service, so the pages load their
// stylesheets and scripts from /jobs/. Never reference assets from the site root.
app.use('/jobs', express.static(path.join(__dirname, '..', 'public'), { index: false, redirect: false }));

const pool = new Pool({ connectionString: process.env.DATABASE_URL });
const jobService = createJobService({ pool });
let careerOps = null; // set by registerCareerOps below; used to run Career Ops inside the portal's own steps
let profileSources = null; // set by registerProfileSources below; keeps the profile up to date from GitHub, a portfolio and LinkedIn

const ready = (async () => {
    await pool.query(`
        CREATE TABLE IF NOT EXISTS job_users (
            id SERIAL PRIMARY KEY,
            username VARCHAR(20) UNIQUE NOT NULL,
            email VARCHAR(255) UNIQUE NOT NULL,
            password_hash TEXT NOT NULL,
            created_at TIMESTAMPTZ NOT NULL DEFAULT now()
        );
        CREATE TABLE IF NOT EXISTS job_roles (
            id SERIAL PRIMARY KEY,
            username VARCHAR(20) NOT NULL REFERENCES job_users(username) ON DELETE CASCADE,
            role TEXT NOT NULL,
            created_at TIMESTAMPTZ NOT NULL DEFAULT now()
        );
        CREATE UNIQUE INDEX IF NOT EXISTS job_roles_username_role_idx ON job_roles (username, lower(role));
        CREATE TABLE IF NOT EXISTS job_locations (
            id SERIAL PRIMARY KEY,
            username VARCHAR(20) NOT NULL REFERENCES job_users(username) ON DELETE CASCADE,
            location TEXT NOT NULL,
            created_at TIMESTAMPTZ NOT NULL DEFAULT now()
        );
        CREATE UNIQUE INDEX IF NOT EXISTS job_locations_username_location_idx ON job_locations (username, lower(location));
        CREATE TABLE IF NOT EXISTS job_profiles (
            username VARCHAR(20) PRIMARY KEY REFERENCES job_users(username) ON DELETE CASCADE,
            work_style VARCHAR(10) NOT NULL DEFAULT 'any',
            salary_min INTEGER,
            salary_max INTEGER,
            education_level VARCHAR(20) NOT NULL DEFAULT 'any',
            experience_years SMALLINT,
            employment_type VARCHAR(20) NOT NULL DEFAULT 'any',
            sponsorship VARCHAR(12) NOT NULL DEFAULT 'any',
            skills TEXT,
            full_name TEXT,
            phone TEXT,
            city TEXT,
            state TEXT,
            linkedin_url TEXT,
            portfolio_url TEXT,
            work_authorization TEXT,
            application_mode VARCHAR(12) NOT NULL DEFAULT 'auto',
            updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
        );
        CREATE TABLE IF NOT EXISTS resumes (
            username VARCHAR(20) PRIMARY KEY REFERENCES job_users(username) ON DELETE CASCADE,
            resume_text TEXT NOT NULL,
            original_filename TEXT,
            version INTEGER NOT NULL DEFAULT 1,
            uploaded_at TIMESTAMPTZ NOT NULL DEFAULT now()
        );
        ALTER TABLE resumes ADD COLUMN IF NOT EXISTS version INTEGER NOT NULL DEFAULT 1;
        ALTER TABLE resumes ADD COLUMN IF NOT EXISTS file_bytes BYTEA;
        ALTER TABLE resumes ADD COLUMN IF NOT EXISTS content_type TEXT;
        ALTER TABLE resumes ADD COLUMN IF NOT EXISTS content_hash TEXT;
        CREATE TABLE IF NOT EXISTS resume_versions (
            id BIGSERIAL PRIMARY KEY,
            username VARCHAR(20) NOT NULL REFERENCES job_users(username) ON DELETE CASCADE,
            version INTEGER NOT NULL,
            resume_text TEXT NOT NULL,
            original_filename TEXT,
            content_type TEXT,
            content_hash TEXT,
            file_bytes BYTEA,
            kind VARCHAR(24) NOT NULL DEFAULT 'upload',
            created_at TIMESTAMPTZ NOT NULL DEFAULT now()
        );
        CREATE INDEX IF NOT EXISTS resume_versions_user_idx ON resume_versions (username, created_at DESC);
        ALTER TABLE job_profiles ADD COLUMN IF NOT EXISTS full_name TEXT;
        ALTER TABLE job_profiles ADD COLUMN IF NOT EXISTS phone TEXT;
        ALTER TABLE job_profiles ADD COLUMN IF NOT EXISTS city TEXT;
        ALTER TABLE job_profiles ADD COLUMN IF NOT EXISTS state TEXT;
        ALTER TABLE job_profiles ADD COLUMN IF NOT EXISTS linkedin_url TEXT;
        ALTER TABLE job_profiles ADD COLUMN IF NOT EXISTS portfolio_url TEXT;
        ALTER TABLE job_profiles ADD COLUMN IF NOT EXISTS work_authorization TEXT;
        ALTER TABLE job_profiles ADD COLUMN IF NOT EXISTS application_mode VARCHAR(12) NOT NULL DEFAULT 'auto';
        DO $$
        BEGIN
            IF to_regclass('public.job_preferences') IS NOT NULL THEN
                INSERT INTO job_roles (username, role)
                    SELECT DISTINCT username, trim(role) FROM job_preferences WHERE trim(role) <> ''
                    ON CONFLICT DO NOTHING;
                INSERT INTO job_locations (username, location)
                    SELECT DISTINCT username, trim(location) FROM job_preferences WHERE trim(COALESCE(location, '')) <> ''
                    ON CONFLICT DO NOTHING;
                INSERT INTO job_profiles (username, work_style, salary_min, salary_max)
                    SELECT DISTINCT ON (username) username, remote_pref, salary_min, salary_max
                    FROM job_preferences ORDER BY username, created_at DESC
                    ON CONFLICT (username) DO NOTHING;
            END IF;
        END $$;
    `);
    // job_applications references job_postings, so initialize the job catalog first.
    await jobService.initialize();
    await pool.query(`
        CREATE TABLE IF NOT EXISTS job_applications (
            id SERIAL PRIMARY KEY,
            username VARCHAR(20) NOT NULL REFERENCES job_users(username) ON DELETE CASCADE,
            job_id TEXT NOT NULL REFERENCES job_postings(id) ON DELETE CASCADE,
            status VARCHAR(32) NOT NULL DEFAULT 'tailoring',
            hagent_issue_id TEXT,
            reviewer_issue_id TEXT,
            tailored_resume TEXT,
            cover_letter TEXT,
            resume_version INTEGER NOT NULL DEFAULT 1,
            cover_letter_version INTEGER NOT NULL DEFAULT 1,
            quality_score SMALLINT,
            quality_verdict VARCHAR(12),
            quality_notes TEXT,
            requires_login BOOLEAN NOT NULL DEFAULT false,
            submission_mode VARCHAR(16) NOT NULL DEFAULT 'auto',
            submission_provider TEXT,
            confirmation_reference TEXT,
            error TEXT,
            created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
            updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
            applied_at TIMESTAMPTZ,
            UNIQUE (username, job_id)
        );
        ALTER TABLE job_applications ADD COLUMN IF NOT EXISTS submission_mode VARCHAR(16) NOT NULL DEFAULT 'auto';
        ALTER TABLE job_applications ADD COLUMN IF NOT EXISTS submission_provider TEXT;
        ALTER TABLE job_applications ADD COLUMN IF NOT EXISTS confirmation_reference TEXT;
        ALTER TABLE job_applications ADD COLUMN IF NOT EXISTS resume_version INTEGER NOT NULL DEFAULT 1;
        ALTER TABLE job_applications ADD COLUMN IF NOT EXISTS cover_letter_version INTEGER NOT NULL DEFAULT 1;
        ALTER TABLE job_applications ADD COLUMN IF NOT EXISTS apply_mode VARCHAR(24);
        ALTER TABLE job_applications ADD COLUMN IF NOT EXISTS resume_hash TEXT;
        ALTER TABLE job_applications ADD COLUMN IF NOT EXISTS resume_version_id BIGINT;
        ALTER TABLE job_applications ADD COLUMN IF NOT EXISTS batch_id TEXT;
        ALTER TABLE job_applications ADD COLUMN IF NOT EXISTS resume_filename TEXT;
        CREATE TABLE IF NOT EXISTS application_batches (
            id TEXT PRIMARY KEY,
            username VARCHAR(20) NOT NULL REFERENCES job_users(username) ON DELETE CASCADE,
            mode VARCHAR(24) NOT NULL,
            status VARCHAR(16) NOT NULL DEFAULT 'running',
            job_ids JSONB NOT NULL DEFAULT '[]'::jsonb,
            skills_by_job JSONB NOT NULL DEFAULT '{}'::jsonb,
            created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
            finished_at TIMESTAMPTZ
        );
        CREATE TABLE IF NOT EXISTS application_batch_items (
            id BIGSERIAL PRIMARY KEY,
            batch_id TEXT NOT NULL REFERENCES application_batches(id) ON DELETE CASCADE,
            job_id TEXT NOT NULL,
            outcome VARCHAR(24) NOT NULL,
            application_id INTEGER,
            detail TEXT,
            created_at TIMESTAMPTZ NOT NULL DEFAULT now()
        );
        CREATE INDEX IF NOT EXISTS job_applications_user_status_idx
            ON job_applications (username, status, updated_at DESC);
        CREATE TABLE IF NOT EXISTS job_application_events (
            id BIGSERIAL PRIMARY KEY,
            application_id INTEGER NOT NULL REFERENCES job_applications(id) ON DELETE CASCADE,
            event_type VARCHAR(40) NOT NULL,
            detail TEXT,
            created_at TIMESTAMPTZ NOT NULL DEFAULT now()
        );
        CREATE TABLE IF NOT EXISTS job_messages (
            id BIGSERIAL PRIMARY KEY,
            username VARCHAR(20) NOT NULL REFERENCES job_users(username) ON DELETE CASCADE,
            application_id INTEGER REFERENCES job_applications(id) ON DELETE CASCADE,
            direction VARCHAR(12) NOT NULL DEFAULT 'inbound',
            sender TEXT NOT NULL,
            subject TEXT,
            body TEXT NOT NULL,
            read_at TIMESTAMPTZ,
            created_at TIMESTAMPTZ NOT NULL DEFAULT now()
        );
        CREATE TABLE IF NOT EXISTS job_notifications (
            id BIGSERIAL PRIMARY KEY,
            username VARCHAR(20) NOT NULL REFERENCES job_users(username) ON DELETE CASCADE,
            kind VARCHAR(40) NOT NULL,
            title TEXT NOT NULL,
            body TEXT,
            link TEXT,
            read_at TIMESTAMPTZ,
            created_at TIMESTAMPTZ NOT NULL DEFAULT now()
        );
        CREATE TABLE IF NOT EXISTS job_saved_jobs (
            username VARCHAR(20) NOT NULL REFERENCES job_users(username) ON DELETE CASCADE,
            job_id TEXT NOT NULL REFERENCES job_postings(id) ON DELETE CASCADE,
            created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
            PRIMARY KEY (username,job_id)
        );
        CREATE TABLE IF NOT EXISTS job_hidden_jobs (
            username VARCHAR(20) NOT NULL REFERENCES job_users(username) ON DELETE CASCADE,
            job_id TEXT NOT NULL REFERENCES job_postings(id) ON DELETE CASCADE,
            reason TEXT,
            created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
            PRIMARY KEY (username,job_id)
        );
        CREATE TABLE IF NOT EXISTS job_saved_searches (
            id BIGSERIAL PRIMARY KEY,
            username VARCHAR(20) NOT NULL REFERENCES job_users(username) ON DELETE CASCADE,
            name TEXT NOT NULL,
            query TEXT,
            location TEXT,
            filters JSONB NOT NULL DEFAULT '{}'::jsonb,
            alerts_enabled BOOLEAN NOT NULL DEFAULT true,
            created_at TIMESTAMPTZ NOT NULL DEFAULT now()
        );
        CREATE TABLE IF NOT EXISTS job_alert_settings (
            username VARCHAR(20) PRIMARY KEY REFERENCES job_users(username) ON DELETE CASCADE,
            email_enabled BOOLEAN NOT NULL DEFAULT true,
            application_updates BOOLEAN NOT NULL DEFAULT true,
            recruiter_messages BOOLEAN NOT NULL DEFAULT true,
            interview_reminders BOOLEAN NOT NULL DEFAULT true,
            digest_frequency VARCHAR(12) NOT NULL DEFAULT 'daily',
            updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
        );
        CREATE TABLE IF NOT EXISTS job_profile_items (
            id BIGSERIAL PRIMARY KEY,
            username VARCHAR(20) NOT NULL REFERENCES job_users(username) ON DELETE CASCADE,
            kind VARCHAR(24) NOT NULL,
            title TEXT NOT NULL,
            organization TEXT,
            start_date DATE,
            end_date DATE,
            description TEXT,
            metadata JSONB NOT NULL DEFAULT '{}'::jsonb,
            created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
            updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
        );
        CREATE TABLE IF NOT EXISTS job_interviews (
            id BIGSERIAL PRIMARY KEY,
            username VARCHAR(20) NOT NULL REFERENCES job_users(username) ON DELETE CASCADE,
            application_id INTEGER REFERENCES job_applications(id) ON DELETE CASCADE,
            scheduled_at TIMESTAMPTZ NOT NULL,
            duration_minutes SMALLINT NOT NULL DEFAULT 30,
            format VARCHAR(16) NOT NULL DEFAULT 'video',
            location_or_url TEXT,
            contact_name TEXT,
            notes TEXT,
            status VARCHAR(16) NOT NULL DEFAULT 'scheduled',
            created_at TIMESTAMPTZ NOT NULL DEFAULT now()
        );
        CREATE TABLE IF NOT EXISTS job_offers (
            id BIGSERIAL PRIMARY KEY,
            username VARCHAR(20) NOT NULL REFERENCES job_users(username) ON DELETE CASCADE,
            application_id INTEGER REFERENCES job_applications(id) ON DELETE CASCADE,
            company TEXT NOT NULL,
            title TEXT NOT NULL,
            salary INTEGER,
            currency VARCHAR(3) NOT NULL DEFAULT 'USD',
            deadline DATE,
            status VARCHAR(16) NOT NULL DEFAULT 'considering',
            notes TEXT,
            created_at TIMESTAMPTZ NOT NULL DEFAULT now()
        );
        CREATE TABLE IF NOT EXISTS job_events (
            id BIGSERIAL PRIMARY KEY,
            username VARCHAR(20) NOT NULL REFERENCES job_users(username) ON DELETE CASCADE,
            title TEXT NOT NULL,
            organizer TEXT,
            starts_at TIMESTAMPTZ NOT NULL,
            location_or_url TEXT,
            event_type VARCHAR(20) NOT NULL DEFAULT 'networking',
            notes TEXT,
            created_at TIMESTAMPTZ NOT NULL DEFAULT now()
        );
        CREATE TABLE IF NOT EXISTS job_company_reviews (
            id BIGSERIAL PRIMARY KEY,
            username VARCHAR(20) NOT NULL REFERENCES job_users(username) ON DELETE CASCADE,
            company TEXT NOT NULL,
            rating SMALLINT NOT NULL CHECK (rating BETWEEN 1 AND 5),
            title TEXT,
            review TEXT,
            anonymous BOOLEAN NOT NULL DEFAULT true,
            created_at TIMESTAMPTZ NOT NULL DEFAULT now()
        );
        CREATE TABLE IF NOT EXISTS job_answer_library (
            id BIGSERIAL PRIMARY KEY,
            username VARCHAR(20) NOT NULL REFERENCES job_users(username) ON DELETE CASCADE,
            question TEXT NOT NULL,
            answer TEXT NOT NULL,
            answer_type VARCHAR(20) NOT NULL DEFAULT 'general',
            approved_for_auto_apply BOOLEAN NOT NULL DEFAULT false,
            updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
            UNIQUE(username,question)
        );
        CREATE TABLE IF NOT EXISTS job_reports (
            id BIGSERIAL PRIMARY KEY,
            username VARCHAR(20) NOT NULL REFERENCES job_users(username) ON DELETE CASCADE,
            job_id TEXT REFERENCES job_postings(id) ON DELETE SET NULL,
            category VARCHAR(32) NOT NULL,
            detail TEXT,
            status VARCHAR(16) NOT NULL DEFAULT 'open',
            created_at TIMESTAMPTZ NOT NULL DEFAULT now()
        );
        CREATE TABLE IF NOT EXISTS job_focus_plans (
            username VARCHAR(20) NOT NULL REFERENCES job_users(username) ON DELETE CASCADE,
            job_id TEXT NOT NULL REFERENCES job_postings(id) ON DELETE CASCADE,
            priority SMALLINT NOT NULL DEFAULT 1 CHECK (priority BETWEEN 1 AND 3),
            stage VARCHAR(24) NOT NULL DEFAULT 'saved',
            next_follow_up TIMESTAMPTZ,
            contact_name TEXT,
            contact_method TEXT,
            notes TEXT,
            created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
            updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
            PRIMARY KEY (username,job_id)
        );
        CREATE TABLE IF NOT EXISTS job_interview_prep (
            id BIGSERIAL PRIMARY KEY,
            username VARCHAR(20) NOT NULL REFERENCES job_users(username) ON DELETE CASCADE,
            job_id TEXT NOT NULL REFERENCES job_postings(id) ON DELETE CASCADE,
            category VARCHAR(32) NOT NULL,
            title TEXT NOT NULL,
            completed BOOLEAN NOT NULL DEFAULT false,
            created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
            UNIQUE(username,job_id,title)
        );
    `);
})();
ready.catch(error => {
    console.error('Database initialization failed:', error.message);
    setTimeout(() => process.exit(1), 0);
});

const COOKIE_OPTIONS = {
    httpOnly: true,
    secure: process.env.COOKIE_SECURE === undefined
        ? process.env.NODE_ENV === 'production'
        : process.env.COOKIE_SECURE === 'true',
    sameSite: 'strict',
    maxAge: 7 * 24 * 60 * 60 * 1000,
};
const USERNAME_PATTERN = /^[a-zA-Z0-9_]{3,20}$/;
const EMAIL_PATTERN = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
const authLimiter = rateLimit({ windowMs: 15 * 60 * 1000, limit: 10, standardHeaders: 'draft-7', legacyHeaders: false });

function signSession(username) {
    return jwt.sign({ jobUsername: username }, JWT_SECRET, { expiresIn: '7d' });
}

function requireAuth(req, res, next) {
    try {
        const payload = jwt.verify(req.cookies.jobs_token || '', JWT_SECRET);
        if (!payload.jobUsername) throw new Error('Invalid session payload.');
        req.jobUsername = payload.jobUsername;
        next();
    } catch (_) {
        res.status(401).json({ error: 'Session expired or invalid. Please log in again.' });
    }
}

const { pageCount, paragraphLines, renderDocument } = require('./documents/export');
const { LIMITS: RESUME_LIMITS, RULES_TEXT } = require('./careerops/rules');
const { READER_VERSION } = require('./careerops/resume');
const asyncRoute = handler => (req, res, next) => Promise.resolve(handler(req, res, next)).catch(next);

async function hagentCli(argv) {
    if (!(HAGENT_URL && HAGENT_TOKEN)) throw new Error('Hagent integration is not configured.');
    const response = await fetch(`${HAGENT_URL}/api/cli`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${HAGENT_TOKEN}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ argv }),
        signal: AbortSignal.timeout(360000),
    });
    if (!response.ok) throw new Error(`Hagent returned HTTP ${response.status}`);
    const result = await response.json();
    if (result.exit_code !== 0) throw new Error(String(result.stderr || result.stdout || 'Hagent command failed').trim());
    return String(result.stdout || '');
}

function parseCreatedIssue(output) {
    const match = output.match(/Created issue ([0-9a-f-]{36})/i);
    if (!match) throw new Error('Hagent did not return a new issue ID.');
    return match[1];
}

function parseLastJson(output) {
    const raw = String(output || '');
    const fenced = [...raw.matchAll(/```(?:json)?\s*([\s\S]*?)```/gi)];
    for (let index = fenced.length - 1; index >= 0; index -= 1) {
        try { return JSON.parse(fenced[index][1].trim()); } catch (_) { /* try an earlier fence */ }
    }
    const cleaned = raw.replace(/```(?:json)?/gi, '').replace(/```/g, '').trim();
    for (let index = cleaned.lastIndexOf('{'); index >= 0;) {
        try { return JSON.parse(cleaned.slice(index)); } catch (_) { /* try an earlier object */ }
        if (index === 0) break;
        index = cleaned.lastIndexOf('{', index - 1);
    }
    return null;
}

async function completedHagentOutput(issueId) {
    const details = await hagentCli(['issue', 'get', issueId]);
    const status = details.match(/^status:\s*(\S+)/m)?.[1] || '';
    if (!['in_review', 'done'].includes(status)) return null;
    const runs = await hagentCli(['issue', 'runs', issueId]);
    const completed = runs.split('\n').find(line => /\scompleted\s/i.test(line));
    const runId = completed?.match(/^([0-9a-f-]{36})/)?.[1];
    return runId ? await hagentCli(['issue', 'run-messages', runId]) : null;
}

function applicationPrompt(job, resumeText, profile = {}, answers = []) {
    return [
        'Tailor the source resume for this exact job without inventing or upgrading any fact.',
        `HARD RULES for the tailored resume (follow every one, no exceptions): ${RULES_TEXT.join(' ')} Drop the least relevant content instead of shrinking it, and never add anything that is not in the source resume.`,
        'Return exactly one JSON object in a ```json fenced block with this schema:',
        '{"resume_markdown":"string","cover_letter":"string","alignment_summary":"string","keywords_used":[],"factual_changes":[],"missing_requirements":[],"submission_recommendation":"PASS|NEEDS_REVIEW"}',
        '', `JOB TITLE: ${job.title}`, `COMPANY: ${job.company || 'Not listed'}`,
        `LOCATION: ${job.location || 'Not listed'}`, `APPLICATION URL: ${job.apply_url}`,
        '', 'JOB DESCRIPTION:', String(job.description || '').slice(0, 24000),
        '', 'SOURCE RESUME (the only allowed source of candidate facts):', String(resumeText || '').slice(0, 32000),
        '', 'CANDIDATE-PROVIDED APPLICATION PROFILE:', JSON.stringify(profile).slice(0, 10000),
        '', 'APPROVED ANSWER LIBRARY (use only for matching questions):', JSON.stringify(answers).slice(0, 12000),
    ].join('\n');
}

async function recordApplicationEvent(applicationId, eventType, detail = null) {
    await pool.query(
        'INSERT INTO job_application_events (application_id,event_type,detail) VALUES ($1,$2,$3)',
        [applicationId, eventType, detail]
    );
}

async function notifyUser(username, kind, title, body = null, link = null) {
    await pool.query(
        `INSERT INTO job_notifications(username,kind,title,body,link)
         SELECT $1::varchar(20),$2::varchar(40),$3::text,$4::text,$5::text WHERE NOT EXISTS (
             SELECT 1 FROM job_notifications WHERE username=$1 AND kind=$2 AND title=$3
             AND read_at IS NULL AND created_at > now() - interval '24 hours'
         )`,
        [username, String(kind).slice(0, 40), String(title).slice(0, 300), body ? String(body).slice(0, 2000) : null, link ? String(link).slice(0, 2000) : null]
    );
}

async function submissionDocuments(application) {
    if (application.apply_mode === 'regular' || application.apply_mode === 'add_skills') {
        const snap = await pool.query(
            `SELECT file_bytes, original_filename, content_type, content_hash
             FROM resume_versions WHERE id=$1 AND username=$2`,
            [application.resume_version_id, application.username]
        );
        const attachment = snap.rows[0] ? resumeAttachment(snap.rows[0]) : null;
        if (!attachment) throw Object.assign(new Error('The stored resume file is missing.'), { statusCode: 409 });
        return { resumeFile: attachment, coverLetter: null };
    }
    return { resumeMarkdown: application.tailored_resume, coverLetter: application.cover_letter };
}

async function submitApplication(applicationId, username) {
    const result = await pool.query(
        `SELECT a.*,p.title,p.company,p.location,p.apply_url,p.description,p.source,
                u.email,pr.full_name,pr.phone,pr.city,pr.state,pr.linkedin_url,pr.portfolio_url,
                pr.work_authorization,pr.application_mode
         FROM job_applications a JOIN job_postings p ON p.id=a.job_id
         JOIN job_users u ON u.username=a.username
         LEFT JOIN job_profiles pr ON pr.username=a.username
         WHERE a.id=$1 AND a.username=$2`, [applicationId, username]
    );
    if (!result.rows.length) throw Object.assign(new Error('Application not found.'), { statusCode: 404 });
    const application = result.rows[0];
    if (application.status !== 'ready_to_submit') {
        throw Object.assign(new Error('The application has not passed quality review.'), { statusCode: 409 });
    }
    if (!SUBMISSION_RUNNER_URL) {
        await pool.query(
            `UPDATE job_applications SET status='action_required',error=$2,updated_at=now() WHERE id=$1`,
            [applicationId, 'This employer portal needs a supported submission connector. Open the tracked link to finish safely.']
        );
        await recordApplicationEvent(applicationId, 'action_required', 'No supported automatic submission connector.');
        await notifyUser(username, 'action_required', `Finish your application for ${application.title}`, 'The resume passed review, but this employer portal needs you to open it and complete the final submission.', application.apply_url);
        return { status: 'action_required' };
    }
    await pool.query("UPDATE job_applications SET status='submitting',error=NULL,updated_at=now() WHERE id=$1", [applicationId]);
    await recordApplicationEvent(applicationId, 'submission_started', application.apply_url);
    try {
        const response = await fetch(`${SUBMISSION_RUNNER_URL}/submit`, {
            method: 'POST',
            headers: {
                'Content-Type': 'application/json',
                ...(SUBMISSION_RUNNER_TOKEN ? { Authorization: `Bearer ${SUBMISSION_RUNNER_TOKEN}` } : {}),
            },
            body: JSON.stringify({
                applicationId, applyUrl: application.apply_url,
                job: { title: application.title, company: application.company, location: application.location, description: application.description, source: application.source },
                candidate: { fullName: application.full_name, email: application.email, phone: application.phone, city: application.city,
                    state: application.state, linkedInUrl: application.linkedin_url, portfolioUrl: application.portfolio_url,
                    workAuthorization: application.work_authorization },
                documents: await submissionDocuments(application),
            }),
            signal: AbortSignal.timeout(120000),
        });
        const outcome = await response.json().catch(() => ({}));
        if (!response.ok || !['submitted', 'action_required', 'unsupported'].includes(outcome.status)) {
            throw new Error(outcome.error || `Submission runner returned HTTP ${response.status}`);
        }
        if (outcome.status === 'submitted' && outcome.confirmationReference) {
            await pool.query(
                `UPDATE job_applications SET status='applied',applied_at=now(),confirmation_reference=$2,
                 submission_provider=$3,error=NULL,updated_at=now() WHERE id=$1`,
                [applicationId, String(outcome.confirmationReference).slice(0, 500), String(outcome.provider || 'submission-runner').slice(0, 100)]
            );
            await recordApplicationEvent(applicationId, 'submitted', String(outcome.confirmationReference));
            await notifyUser(username, 'application_submitted', `Application submitted: ${application.title}`, `Confirmation: ${outcome.confirmationReference}`, '/jobs#applications');
            return { status: 'applied' };
        }
        const reason = String(outcome.reason || (outcome.status === 'unsupported' ? 'This employer portal is not supported yet.' : 'Login or an unanswered question is required.')).slice(0, 1000);
        await pool.query(
            `UPDATE job_applications SET status='action_required',requires_login=$2,error=$3,updated_at=now() WHERE id=$1`,
            [applicationId, Boolean(outcome.requiresLogin), reason]
        );
        await recordApplicationEvent(applicationId, 'action_required', reason);
        await notifyUser(username, 'action_required', `Action needed for ${application.title}`, reason, application.apply_url);
        return { status: 'action_required' };
    } catch (error) {
        await pool.query("UPDATE job_applications SET status='needs_review',error=$2,updated_at=now() WHERE id=$1", [applicationId, error.message]);
        await recordApplicationEvent(applicationId, 'submission_failed', error.message);
        throw error;
    }
}

async function syncApplication(row) {
    if (row.status === 'tailoring' && row.hagent_issue_id) {
        const output = await completedHagentOutput(row.hagent_issue_id);
        if (output) {
            const tailored = parseLastJson(output);
            if (!tailored?.resume_markdown) throw new Error('Recruiter output was not valid structured resume JSON.');
            const reviewPrompt = [
                `Independently audit this tailored resume for truthfulness, relevance, clarity, and ATS readability. It must follow these resume rules: ${RULES_TEXT.join(' ')} Fail it if any rule is broken.`,
                'Return exactly one JSON object in a ```json fenced block with this schema:',
                '{"verdict":"PASS|FAIL","score":0,"unsupported_claims":[],"missing_requirements":[],"notes":"string"}',
                '', 'SOURCE RESUME:', String(row.resume_text || '').slice(0, 24000),
                '', 'JOB DESCRIPTION:', String(row.description || '').slice(0, 18000),
                '', 'TAILORED RESULT:', JSON.stringify(tailored).slice(0, 30000),
            ].join('\n');
            const created = await hagentCli(['issue', 'create', '--project', HAGENT_PROJECT_ID,
                '--title', `Review tailored resume: ${row.title}`, '--description', reviewPrompt,
                '--assignee', HAGENT_REVIEWER_AGENT_ID, '--status', 'todo']);
            await pool.query(
                `UPDATE job_applications SET status='verifying',reviewer_issue_id=$2,tailored_resume=$3,
                 cover_letter=$4,quality_notes=$5,updated_at=now() WHERE id=$1`,
                [row.id, parseCreatedIssue(created), tailored.resume_markdown,
                    tailored.cover_letter || '', JSON.stringify(tailored.alignment_summary || '')]
            );
            await recordApplicationEvent(row.id, 'tailoring_complete', 'Independent resume review started.');
        }
    } else if (row.status === 'verifying' && row.reviewer_issue_id) {
        const output = await completedHagentOutput(row.reviewer_issue_id);
        if (output) {
            const review = parseLastJson(output);
            const score = Number(review?.score || 0);
            const passed = review?.verdict === 'PASS' && score >= 85 && !(review.unsupported_claims || []).length;
            await pool.query(
                `UPDATE job_applications SET status=$2,quality_score=$3,quality_verdict=$4,
                 quality_notes=$5,updated_at=now() WHERE id=$1`,
                [row.id, passed ? 'ready_to_submit' : 'needs_review', score,
                    review?.verdict || 'FAIL', JSON.stringify(review || {})]
            );
            await recordApplicationEvent(row.id, passed ? 'quality_passed' : 'quality_failed', JSON.stringify(review || {}));
            if (passed) {
                await notifyUser(row.username, 'application_ready', `Application ready: ${row.title}`, `Quality review passed with a score of ${score}/100.`, '/jobs#applications');
                const profile = await pool.query('SELECT application_mode FROM job_profiles WHERE username=$1', [row.username]);
                if ((profile.rows[0]?.application_mode || 'auto') === 'auto') await submitApplication(row.id, row.username);
            } else {
                await notifyUser(row.username, 'review_needed', `Review needed: ${row.title}`, 'The tailored application did not pass the independent quality gate.', '/jobs#applications');
            }
        }
    }
}

app.get('/health', async (_req, res) => {
    try {
        await ready;
        await pool.query('SELECT 1');
        res.json({ ok: true });
    } catch (_) {
        res.status(503).json({ ok: false });
    }
});

app.get('/api/jobs/meta', (_req, res) => res.json({
    name: 'Job Portal',
    version: APP_VERSION,
    level: 'stable',
    releasedAt: '2026-12-04',
    documents: [
        { name: 'Product guide', version: APP_VERSION, level: 'stable', path: '/jobs#profile' },
        { name: 'Release notes', version: APP_VERSION, level: 'stable', path: '/jobs/updates' },
        { name: 'Job source registry', version: '1.1.0', level: 'controlled', path: '/jobs/updates#documents' },
        { name: 'Application automation policy', version: '1.2.0', level: 'controlled', path: '/jobs/updates#documents' },
        { name: 'Submission runner', version: '0.1.0', level: 'beta', path: '/jobs/updates#known-limitations' },
    ],
}));

app.get(['/updates', '/updates/', '/jobs/updates', '/jobs/updates/'], (_req, res) => {
    sendPage(res, 'updates.html');
});

// Open tabs ask this to find out whether a newer version has been deployed.
app.get('/api/jobs/version', (_req, res) => {
    res.set('Cache-Control', 'no-store').json({ build: BUILD_ID });
});

app.get(['/', '/jobs', '/jobs/'], (_req, res) => {
    sendPage(res, 'index.html');
});

app.post('/api/jobs/auth/signup', authLimiter, async (req, res) => {
    const { username, email, password } = req.body || {};
    if (!USERNAME_PATTERN.test(username || '')) return res.status(400).json({ error: 'Username must be 3-20 characters using letters, numbers, or underscore.' });
    if (!EMAIL_PATTERN.test(email || '')) return res.status(400).json({ error: 'Enter a valid email address.' });
    if (typeof password !== 'string' || password.length < 8) return res.status(400).json({ error: 'Password must be at least 8 characters.' });
    try {
        await ready;
        const hash = await bcrypt.hash(password, 12);
        const result = await pool.query(
            'INSERT INTO job_users (username,email,password_hash) VALUES ($1,$2,$3) RETURNING username',
            [username.toLowerCase(), email.toLowerCase(), hash]
        );
        res.cookie('jobs_token', signSession(result.rows[0].username), COOKIE_OPTIONS);
        res.status(201).json({ username: result.rows[0].username });
    } catch (error) {
        if (error.code === '23505') return res.status(409).json({ error: 'That username or email is already registered.' });
        console.error('signup failed:', error.message);
        res.status(500).json({ error: 'Unable to create the account.' });
    }
});

app.post('/api/jobs/auth/login', authLimiter, async (req, res) => {
    const { username, password } = req.body || {};
    try {
        await ready;
        const result = await pool.query('SELECT username,password_hash FROM job_users WHERE username=$1', [String(username || '').toLowerCase()]);
        if (!result.rows.length || !await bcrypt.compare(String(password || ''), result.rows[0].password_hash)) {
            return res.status(401).json({ error: 'Invalid username or password.' });
        }
        res.cookie('jobs_token', signSession(result.rows[0].username), COOKIE_OPTIONS);
        res.json({ username: result.rows[0].username });
    } catch (error) {
        console.error('login failed:', error.message);
        res.status(500).json({ error: 'Unable to log in.' });
    }
});

app.post('/api/jobs/auth/logout', (_req, res) => {
    res.clearCookie('jobs_token', COOKIE_OPTIONS);
    res.json({ ok: true });
});
app.get('/api/jobs/auth/me', requireAuth, (req, res) => res.json({ username: req.jobUsername }));

const PROFILE_DEFAULTS = {
    workStyle: 'any', salaryMin: null, salaryMax: null, educationLevel: 'any',
    experienceYears: null, employmentType: 'any', sponsorship: 'any', skills: '', fullName: '',
    phone: '', city: '', state: '', linkedInUrl: '', portfolioUrl: '', workAuthorization: '',
    applicationMode: 'auto',
};

app.get('/api/jobs/profile', requireAuth, asyncRoute(async (req, res) => {
    const [roles, locations, profile] = await Promise.all([
        pool.query('SELECT id,role FROM job_roles WHERE username=$1 ORDER BY created_at', [req.jobUsername]),
        pool.query('SELECT id,location FROM job_locations WHERE username=$1 ORDER BY created_at', [req.jobUsername]),
        pool.query(
            `SELECT work_style AS "workStyle",salary_min AS "salaryMin",salary_max AS "salaryMax",
                    education_level AS "educationLevel",experience_years AS "experienceYears",
                    employment_type AS "employmentType",sponsorship,skills,full_name AS "fullName",
                    phone,city,state,linkedin_url AS "linkedInUrl",portfolio_url AS "portfolioUrl",
                    work_authorization AS "workAuthorization",application_mode AS "applicationMode"
             FROM job_profiles WHERE username=$1`,
            [req.jobUsername]
        ),
    ]);
    res.json({ roles: roles.rows, locations: locations.rows, profile: { ...PROFILE_DEFAULTS, ...(profile.rows[0] || {}) } });
}));

app.post('/api/jobs/profile/roles', requireAuth, asyncRoute(async (req, res) => {
    const role = String(req.body?.role || '').trim();
    if (!role || role.length > 100) return res.status(400).json({ error: 'Enter a role up to 100 characters.' });
    try {
        const result = await pool.query('INSERT INTO job_roles (username,role) VALUES ($1,$2) RETURNING id,role', [req.jobUsername, role]);
        res.status(201).json({ role: result.rows[0] });
    } catch (error) {
        if (error.code === '23505') return res.status(409).json({ error: 'You are already tracking that role.' });
        throw error;
    }
}));

app.delete('/api/jobs/profile/roles/:id', requireAuth, asyncRoute(async (req, res) => {
    await pool.query('DELETE FROM job_roles WHERE id=$1 AND username=$2', [req.params.id, req.jobUsername]);
    res.json({ ok: true });
}));

app.post('/api/jobs/profile/locations', requireAuth, asyncRoute(async (req, res) => {
    const location = String(req.body?.location || '').trim();
    if (!location || location.length > 100) return res.status(400).json({ error: 'Enter a location up to 100 characters.' });
    try {
        const result = await pool.query('INSERT INTO job_locations (username,location) VALUES ($1,$2) RETURNING id,location', [req.jobUsername, location]);
        res.status(201).json({ location: result.rows[0] });
    } catch (error) {
        if (error.code === '23505') return res.status(409).json({ error: 'You already added that location.' });
        throw error;
    }
}));

app.delete('/api/jobs/profile/locations/:id', requireAuth, asyncRoute(async (req, res) => {
    await pool.query('DELETE FROM job_locations WHERE id=$1 AND username=$2', [req.params.id, req.jobUsername]);
    res.json({ ok: true });
}));

app.put('/api/jobs/profile', requireAuth, asyncRoute(async (req, res) => {
    const {
        workStyle = 'any', salaryMin, salaryMax, educationLevel = 'any', experienceYears,
        employmentType = 'any', sponsorship = 'any', skills = '', fullName = '', phone = '',
        city = '', state = '', linkedInUrl = '', portfolioUrl = '', workAuthorization = '',
        applicationMode = 'auto',
    } = req.body || {};
    if (!['any', 'remote', 'hybrid', 'onsite'].includes(workStyle)) return res.status(400).json({ error: 'Invalid work style.' });
    if (!['any', 'high_school', 'associate', 'bachelor', 'master', 'doctorate'].includes(educationLevel)) return res.status(400).json({ error: 'Invalid education level.' });
    if (!['any', 'full_time', 'part_time', 'contract', 'internship'].includes(employmentType)) return res.status(400).json({ error: 'Invalid employment type.' });
    if (!['any', 'required', 'not_required'].includes(sponsorship)) return res.status(400).json({ error: 'Invalid sponsorship preference.' });
    if (!['auto', 'hybrid', 'review'].includes(applicationMode)) return res.status(400).json({ error: 'Invalid application mode.' });
    const optionalNumber = value => value === '' || value === null || value === undefined ? null : Number(value);
    const min = optionalNumber(salaryMin); const max = optionalNumber(salaryMax); const years = optionalNumber(experienceYears);
    if ((min !== null && (!Number.isInteger(min) || min < 0 || min > 10000000)) || (max !== null && (!Number.isInteger(max) || max < 0 || max > 10000000))) {
        return res.status(400).json({ error: 'Salary values must be whole numbers between 0 and 10,000,000.' });
    }
    if (min !== null && max !== null && max < min) return res.status(400).json({ error: 'Maximum salary cannot be lower than minimum salary.' });
    if (years !== null && (!Number.isInteger(years) || years < 0 || years > 60)) return res.status(400).json({ error: 'Experience must be between 0 and 60 years.' });
    const skillText = String(skills).trim();
    if (skillText.length > 1000) return res.status(400).json({ error: 'Skills must be 1,000 characters or fewer.' });
    const clean = (value, max) => String(value || '').trim().slice(0, max);
    const url = (value, label) => {
        const result = clean(value, 500);
        if (result && !/^https:\/\//i.test(result)) throw Object.assign(new Error(`${label} must start with https://`), { statusCode: 400 });
        return result || null;
    };
    let linkedIn; let portfolio;
    try { linkedIn = url(linkedInUrl, 'LinkedIn URL'); portfolio = url(portfolioUrl, 'Portfolio URL'); }
    catch (error) { return res.status(error.statusCode).json({ error: error.message }); }
    const result = await pool.query(
        `INSERT INTO job_profiles (username,work_style,salary_min,salary_max,education_level,experience_years,employment_type,sponsorship,skills,
             full_name,phone,city,state,linkedin_url,portfolio_url,work_authorization,application_mode)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17)
         ON CONFLICT (username) DO UPDATE SET work_style=$2,salary_min=$3,salary_max=$4,education_level=$5,
             experience_years=$6,employment_type=$7,sponsorship=$8,skills=$9,full_name=$10,phone=$11,city=$12,
             state=$13,linkedin_url=$14,portfolio_url=$15,work_authorization=$16,application_mode=$17,updated_at=now()
         RETURNING work_style AS "workStyle",salary_min AS "salaryMin",salary_max AS "salaryMax",
                   education_level AS "educationLevel",experience_years AS "experienceYears",
                   employment_type AS "employmentType",sponsorship,skills,full_name AS "fullName",phone,city,state,
                   linkedin_url AS "linkedInUrl",portfolio_url AS "portfolioUrl",work_authorization AS "workAuthorization",
                   application_mode AS "applicationMode"`,
        [req.jobUsername, workStyle, min, max, educationLevel, years, employmentType, sponsorship, skillText || null,
            clean(fullName, 160) || null, clean(phone, 40) || null, clean(city, 100) || null, clean(state, 100) || null,
            linkedIn, portfolio, clean(workAuthorization, 200) || null, applicationMode]
    );
    res.json({ profile: result.rows[0] });
}));

const resumeUpload = multer({ storage: multer.memoryStorage(), limits: { fileSize: 5 * 1024 * 1024, files: 1 } });
app.post('/api/jobs/resume', requireAuth, resumeUpload.single('resume'), async (req, res) => {
    try {
        let text = String(req.body?.resumeText || '').trim();
        let filename = null;
        let fileBytes = null;
        let contentType = null;
        if (req.file) {
            if (req.file.mimetype !== 'application/pdf') return res.status(400).json({ error: 'Only PDF resumes are accepted.' });
            fileBytes = Buffer.from(req.file.buffer);
            contentType = req.file.mimetype;
            text = String((await pdfParse(fileBytes)).text || '').trim();
            filename = path.basename(req.file.originalname).slice(0, 255);
        }
        if (!text) return res.status(400).json({ error: 'The resume contains no readable text.' });
        if (text.length > 200000) return res.status(400).json({ error: 'Resume text is too long.' });
        const contentHash = fileBytes ? sha256Buffer(fileBytes) : null;
        const saved = await pool.query(
            `INSERT INTO resumes (username,resume_text,original_filename,version,file_bytes,content_type,content_hash)
             VALUES ($1,$2,$3,1,$4,$5,$6)
             ON CONFLICT (username) DO UPDATE SET resume_text=$2,original_filename=$3,
                 version=resumes.version+1,uploaded_at=now(),file_bytes=$4,content_type=$5,content_hash=$6
             RETURNING version`,
            [req.jobUsername, text, filename, fileBytes, contentType, contentHash]
        );
        await pool.query(
            `INSERT INTO resume_versions (username,version,resume_text,original_filename,content_type,content_hash,file_bytes,kind)
             VALUES ($1,$2,$3,$4,$5,$6,$7,'upload')`,
            [req.jobUsername, saved.rows[0].version, text, filename, contentType, contentHash, fileBytes]
        );
        res.json({ ok: true, length: text.length, hasFile: Boolean(fileBytes) });
    } catch (error) {
        console.error('resume upload failed:', error.message);
        res.status(400).json({ error: 'Unable to read that resume.' });
    }
});

app.get('/api/jobs/resume', requireAuth, asyncRoute(async (req, res) => {
    const result = await pool.query(
        `SELECT original_filename AS "originalFilename",version,uploaded_at AS "uploadedAt",
                length(resume_text)::int AS length,(file_bytes IS NOT NULL) AS "hasFile",content_type AS "contentType"
         FROM resumes WHERE username=$1`,
        [req.jobUsername]
    );
    res.json({ resume: result.rows[0] || null });
}));

app.get('/api/jobs/recommendations', requireAuth, async (req, res) => {
    try {
        await ready;
        const [rolesResult, locationsResult, profileResult, resumeResult] = await Promise.all([
            pool.query('SELECT role FROM job_roles WHERE username=$1', [req.jobUsername]),
            pool.query('SELECT location FROM job_locations WHERE username=$1', [req.jobUsername]),
            pool.query(
                `SELECT work_style AS remote_pref,salary_min,salary_max,education_level,experience_years,
                        employment_type,sponsorship,skills FROM job_profiles WHERE username=$1`,
                [req.jobUsername]
            ),
            pool.query('SELECT resume_text FROM resumes WHERE username=$1', [req.jobUsername]),
        ]);
        if (!rolesResult.rows.length) return res.json({ recommendations: [], message: 'Add a job role to get recommendations.' });
        const profile = profileResult.rows[0] || { remote_pref: 'any', education_level: 'any', employment_type: 'any', sponsorship: 'any', skills: '' };
        const locations = locationsResult.rows.length ? locationsResult.rows : [{ location: null }];
        const preferences = rolesResult.rows.flatMap(role => locations.map(location => ({ ...profile, role: role.role, location: location.location })));
        await jobService.refreshForPreferences(preferences);
        const remembered = careerOps ? await careerOps.rememberedSkills(req.jobUsername).catch(() => []) : [];
        const candidateText = `${profile.skills || ''} ${remembered.join(' ')} ${resumeResult.rows[0]?.resume_text || ''}`.trim();
        const recommendations = await jobService.recommendations(preferences, candidateText);
        const [saved, hidden, applications] = await Promise.all([
            pool.query('SELECT job_id FROM job_saved_jobs WHERE username=$1', [req.jobUsername]),
            pool.query('SELECT job_id FROM job_hidden_jobs WHERE username=$1', [req.jobUsername]),
            pool.query('SELECT job_id,status,applied_at FROM job_applications WHERE username=$1', [req.jobUsername]),
        ]);
        const applicationByJob = new Map(applications.rows.map(row => [row.job_id, { status: row.status, appliedAt: row.applied_at }]));
        // "New" = first collected, or posted, in the last 3 days.
        const newSince = Date.now() - 3 * 24 * 60 * 60 * 1000;
        const isNewJob = job => [job.firstSeenAt, job.postedAt].some(value => value && new Date(value).getTime() >= newSince);
        const savedIds = new Set(saved.rows.map(row => row.job_id));
        const hiddenIds = new Set(hidden.rows.map(row => row.job_id));
        res.json({ recommendations: recommendations.filter(job => !hiddenIds.has(job.id)).map(job => ({ ...job, saved: savedIds.has(job.id), isNew: isNewJob(job), application: applicationByJob.get(job.id) || null })) });
    } catch (error) {
        console.error('recommendations failed:', error.message);
        res.status(502).json({ error: 'Unable to refresh job recommendations right now.' });
    }
});

app.get('/api/jobs/search', requireAuth, asyncRoute(async (req, res) => {
    await ready;
    const filters = parseSearchFilters(req.query);
    const [rolesResult, locationsResult, profileResult, resumeResult] = await Promise.all([
        pool.query('SELECT role FROM job_roles WHERE username=$1', [req.jobUsername]),
        pool.query('SELECT location FROM job_locations WHERE username=$1', [req.jobUsername]),
        pool.query(
            `SELECT work_style AS remote_pref,salary_min,salary_max,education_level,experience_years,
                    employment_type,sponsorship,skills FROM job_profiles WHERE username=$1`,
            [req.jobUsername]
        ),
        pool.query('SELECT resume_text FROM resumes WHERE username=$1', [req.jobUsername]),
    ]);
    const profile = profileResult.rows[0] || { remote_pref: 'any', education_level: 'any', employment_type: 'any', sponsorship: 'any', skills: '' };
    const locations = locationsResult.rows.length ? locationsResult.rows : [{ location: null }];
    const roles = rolesResult.rows.length ? rolesResult.rows : [{ role: '' }];
    const preferences = roles.flatMap(role => locations.map(location => ({ ...profile, role: role.role, location: location.location })));
    const remembered = careerOps ? await careerOps.rememberedSkills(req.jobUsername).catch(() => []) : [];
    const resumeText = `${profile.skills || ''} ${remembered.join(' ')} ${resumeResult.rows[0]?.resume_text || ''}`.trim();
    res.json(await searchPostings(pool, { username: req.jobUsername, filters, preferences, resumeText }));
}));

app.get('/api/jobs/status', requireAuth, asyncRoute(async (_req, res) => {
    await ready;
    const status = await jobService.status();
    const hagentConfigured = Boolean(HAGENT_URL && HAGENT_TOKEN && HAGENT_PROJECT_ID && HAGENT_RECRUITER_AGENT_ID && HAGENT_REVIEWER_AGENT_ID);
    const submissionRunnerConfigured = Boolean(SUBMISSION_RUNNER_URL && SUBMISSION_RUNNER_TOKEN);
    res.json({
        ...status,
        automation: {
            hagentConfigured,
            submissionRunnerConfigured,
            autoApplyOperational: hagentConfigured && submissionRunnerConfigured,
        },
    });
}));

function applyContext() {
    return {
        pool, recordApplicationEvent, notifyUser, submitApplication,
        startCareerOps: (username, jobId) => startCareerOpsApplication(username, jobId),
    };
}

async function startCareerOpsApplication(username, jobId) {
    if (!(HAGENT_URL && HAGENT_TOKEN && HAGENT_PROJECT_ID && HAGENT_RECRUITER_AGENT_ID && HAGENT_REVIEWER_AGENT_ID)) {
        // Without Hagent, Career Ops prepares the application (fact-checked resume, cover letter, ATS score).
        // It waits "ready to submit" for the user to review and apply; it is never sent automatically.
        if (!careerOps) throw Object.assign(new Error('Application preparation is not available yet.'), { statusCode: 503 });
        const prepared = await careerOps.createPreparedApplication(username, String(jobId || ''));
        return { application: prepared.application, preparedBy: 'career-ops', ats: prepared.ats, applyUrl: prepared.applyUrl };
    }
    const [jobResult, resumeResult, profileResult, answerResult] = await Promise.all([
        pool.query('SELECT * FROM job_postings WHERE id=$1 AND active=true', [jobId]),
        pool.query('SELECT resume_text FROM resumes WHERE username=$1', [username]),
        pool.query('SELECT * FROM job_profiles WHERE username=$1', [username]),
        pool.query('SELECT question,answer,answer_type FROM job_answer_library WHERE username=$1 AND approved_for_auto_apply=true', [username]),
    ]);
    if (!jobResult.rows.length) throw Object.assign(new Error('That job is no longer available.'), { statusCode: 404 });
    if (!resumeResult.rows.length) throw Object.assign(new Error('Upload your source resume before starting an application.'), { statusCode: 400 });
    const job = jobResult.rows[0];
    const existing = await pool.query('SELECT * FROM job_applications WHERE username=$1 AND job_id=$2', [username, jobId]);
    if (existing.rows.length) throw Object.assign(new Error('This job is already in your application tracker.'), { statusCode: 409, application: existing.rows[0] });
    const created = await hagentCli(['issue', 'create', '--project', HAGENT_PROJECT_ID,
        '--title', `Tailor resume: ${job.title} at ${job.company || 'Unknown company'}`,
        '--description', applicationPrompt(job, resumeResult.rows[0].resume_text, profileResult.rows[0] || {}, answerResult.rows),
        '--assignee', HAGENT_RECRUITER_AGENT_ID, '--status', 'todo']);
    const result = await pool.query(
        `INSERT INTO job_applications (username,job_id,hagent_issue_id,status,requires_login,apply_mode)
         VALUES ($1,$2,$3,'tailoring',false,'career_ops') RETURNING *`,
        [username, jobId, parseCreatedIssue(created)]
    );
    await recordApplicationEvent(result.rows[0].id, 'created', 'Resume tailoring queued with Hagent.');
    // Every application carries a Career Ops evaluation (score, legitimacy, CV gaps); never blocks or fails the application.
    careerOps?.evaluateJobForUser(username, jobId).catch(error => console.error('Career Ops evaluation failed:', error.message));
    await notifyUser(username, 'application_started', `Tailoring started: ${job.title}`, `Hagent is preparing and independently reviewing your application for ${job.company || 'this employer'}.`, '/jobs#applications');
    return { application: result.rows[0], preparedBy: 'hagent' };
}

app.post('/api/jobs/applications', requireAuth, asyncRoute(async (req, res) => {
    try {
        const prepared = await startCareerOpsApplication(req.jobUsername, String(req.body?.jobId || ''));
        res.status(prepared.preparedBy === 'career-ops' ? 201 : 202).json(prepared);
    } catch (error) {
        if (!error.statusCode) throw error;
        res.status(error.statusCode).json({ error: error.message, ...(error.application ? { application: error.application } : {}) });
    }
}));

async function resolveDirectJobId(username, body) {
    let jobId = String(body?.jobId || '');
    if (jobId) return jobId;
    const pasted = pastedJob(body || {});
    if (!pasted) throw Object.assign(new Error('Provide a job title and the full job description.'), { statusCode: 400 });
    if (!/^https:\/\//i.test(pasted.applyUrl || '')) throw Object.assign(new Error('Add the https link to the posting so you can open the employer application.'), { statusCode: 400 });
    if (!careerOps?.saveManualJob) throw Object.assign(new Error('Application preparation is not available yet.'), { statusCode: 503 });
    return (await careerOps.saveManualJob(pasted)).id;
}

app.post('/api/jobs/applications/direct', requireAuth, asyncRoute(async (req, res) => {
    const mode = String(req.body?.mode || '');
    if (mode !== 'regular' && mode !== 'add_skills') return res.status(400).json({ error: 'Choose Regular resume or Add skills.' });
    try {
        const jobId = await resolveDirectJobId(req.jobUsername, req.body || {});
        const result = await applyToJob(applyContext(), { username: req.jobUsername, jobId, mode, skills: req.body?.skills });
        if (result.outcome === 'skipped') return res.status(409).json({ error: result.detail || 'This job is already in your application tracker.', application: { id: result.applicationId } });
        if (result.outcome === 'failed') return res.status(400).json({ error: result.detail || 'Unable to apply.' });
        res.status(201).json(result);
    } catch (error) {
        if (error.statusCode) return res.status(error.statusCode).json({ error: error.message });
        throw error;
    }
}));

app.post('/api/jobs/applications/batch/preview', requireAuth, asyncRoute(async (req, res) => {
    try {
        let jobIds = (Array.isArray(req.body?.jobIds) ? req.body.jobIds : []).map(id => String(id || '').trim()).filter(Boolean);
        if (!jobIds.length) jobIds = [await resolveDirectJobId(req.jobUsername, req.body || {})];
        res.json(await previewMissingSkills(pool, req.jobUsername, jobIds));
    } catch (error) {
        if (error.statusCode) return res.status(error.statusCode).json({ error: error.message });
        throw error;
    }
}));

const batchesRunning = new Set();
async function batchSummary(batchId, username) {
    const found = await pool.query('SELECT id, mode, status, created_at, finished_at FROM application_batches WHERE id=$1 AND username=$2', [batchId, username]);
    if (!found.rows.length) return null;
    const items = await pool.query(
        `SELECT i.job_id AS "jobId", i.outcome, i.application_id AS "applicationId", i.detail,
                p.title, p.company, p.apply_url AS "applyUrl"
         FROM application_batch_items i LEFT JOIN job_postings p ON p.id = i.job_id
         WHERE i.batch_id=$1 ORDER BY i.id`,
        [batchId]
    );
    const counts = { submitted: 0, ready: 0, needs_you: 0, skipped: 0, failed: 0, preparing: 0 };
    for (const item of items.rows) if (Object.prototype.hasOwnProperty.call(counts, item.outcome)) counts[item.outcome] += 1;
    return { ...found.rows[0], counts, items: items.rows };
}

async function processBatch(batchId) {
    if (batchesRunning.has(batchId)) return;
    batchesRunning.add(batchId);
    try {
        const found = await pool.query('SELECT * FROM application_batches WHERE id=$1', [batchId]);
        const batch = found.rows[0];
        if (!batch || batch.status !== 'running') return;
        const done = new Set((await pool.query('SELECT job_id FROM application_batch_items WHERE batch_id=$1', [batchId])).rows.map(row => row.job_id));
        const remaining = (Array.isArray(batch.job_ids) ? batch.job_ids : []).filter(id => !done.has(id));
        if (remaining.length) {
            await runBatch({
                jobIds: remaining,
                mode: batch.mode,
                skillsByJob: batch.skills_by_job || {},
                applyToJob: args => applyToJob(applyContext(), { ...args, username: batch.username, batchId }),
                onResult: result => pool.query(
                    `INSERT INTO application_batch_items (batch_id, job_id, outcome, application_id, detail) VALUES ($1,$2,$3,$4,$5)`,
                    [batchId, result.jobId, result.outcome, result.applicationId || null, result.detail ? String(result.detail).slice(0, 500) : null]
                ),
            });
        }
        const finished = await pool.query(`UPDATE application_batches SET status='done', finished_at=now() WHERE id=$1 AND status='running' RETURNING username`, [batchId]);
        if (finished.rows.length) {
            const summary = await batchSummary(batchId, finished.rows[0].username);
            const counts = summary?.counts || {};
            await notifyUser(finished.rows[0].username, 'application_batch', 'Apply batch finished',
                `${counts.submitted || 0} submitted, ${counts.ready || 0} ready, ${counts.needs_you || 0} need you, ${counts.skipped || 0} skipped, ${counts.failed || 0} failed.`,
                '/jobs#applications');
        }
    } catch (error) {
        console.error('batch failed:', error.message);
    } finally {
        batchesRunning.delete(batchId);
    }
}

app.post('/api/jobs/applications/batch', requireAuth, asyncRoute(async (req, res) => {
    const mode = String(req.body?.mode || '');
    if (!['career_ops', 'regular', 'add_skills'].includes(mode)) return res.status(400).json({ error: 'Choose Career Ops, Regular resume, or Add skills.' });
    const seen = new Set();
    const unique = [];
    const skipped = [];
    for (const raw of Array.isArray(req.body?.jobIds) ? req.body.jobIds : []) {
        const jobId = String(raw || '').trim();
        if (!jobId) continue;
        if (seen.has(jobId)) { skipped.push(jobId); continue; }
        seen.add(jobId);
        unique.push(jobId);
    }
    if (!unique.length) return res.status(400).json({ error: 'Select at least one job.' });
    if (unique.length > BATCH_CAP) return res.status(400).json({ error: `Select at most ${BATCH_CAP} jobs at a time.` });
    const skillsByJob = mode === 'add_skills' && req.body?.skillsByJob && typeof req.body.skillsByJob === 'object' ? req.body.skillsByJob : {};
    const batchId = crypto.randomUUID();
    await pool.query(
        `INSERT INTO application_batches (id, username, mode, status, job_ids, skills_by_job) VALUES ($1,$2,$3,'running',$4::jsonb,$5::jsonb)`,
        [batchId, req.jobUsername, mode, JSON.stringify(unique), JSON.stringify(skillsByJob)]
    );
    for (const jobId of skipped) {
        await pool.query(
            `INSERT INTO application_batch_items (batch_id, job_id, outcome, detail) VALUES ($1,$2,'skipped',$3)`,
            [batchId, jobId, 'Already selected in this batch.']
        );
    }
    setImmediate(() => { processBatch(batchId).catch(error => console.error('batch failed:', error.message)); });
    res.status(202).json({ batchId, total: unique.length });
}));

app.get('/api/jobs/applications/batches/:id', requireAuth, asyncRoute(async (req, res) => {
    const summary = await batchSummary(req.params.id, req.jobUsername);
    if (!summary) return res.status(404).json({ error: 'Batch not found.' });
    res.json(summary);
}));

// Progress of applications Hagent is still working on is checked in the background. The list used to wait
// for every Hagent call (up to six minutes each), which left the Applications view blank.
const applicationsBeingSynced = new Set();
async function syncPendingApplications(username) {
    const pending = (await pool.query(
        `SELECT a.*,p.title,p.company,p.location,p.apply_url,p.source,p.description,r.resume_text
         FROM job_applications a JOIN job_postings p ON p.id=a.job_id
         LEFT JOIN resumes r ON r.username=a.username
         WHERE a.username=$1 AND a.status IN ('tailoring','verifying') ORDER BY a.updated_at DESC`, [username]
    )).rows.filter(row => !applicationsBeingSynced.has(row.id));
    pending.forEach(row => applicationsBeingSynced.add(row.id));
    for (const row of pending) {
        try { await syncApplication(row); }
        catch (error) {
            await pool.query("UPDATE job_applications SET status='needs_review',error=$2,updated_at=now() WHERE id=$1", [row.id, error.message]).catch(() => {});
        } finally { applicationsBeingSynced.delete(row.id); }
    }
}

// Applications Hagent could not finish, or whose review failed, are rewritten by Career Ops without anyone asking.
// Career Ops never submits anything: the result lands in "Ready to submit" for the person to review.
const REWRITE_AFTER_MINUTES = 30;
const REWRITE_FAILED = 'Automatic rewrite failed';
const applicationsBeingRewritten = new Set();
// Hard rule: a resume is one page. Pages are measured with the same layout the PDF uses; the result is remembered per draft.
const pageCache = new Map();
function resumeFactsOf(row) {
    if (!row.tailored_resume) return { pages: null, summaryLines: null };
    const key = `${row.id}:${row.resume_version}:${String(row.tailored_resume).length}`;
    if (!pageCache.has(key)) {
        let facts = { pages: null, summaryLines: null };
        try {
            const markdown = String(row.tailored_resume);
            const summary = (markdown.match(/^##\s+Summary\s*\n+([^\n]+)/mi) || [])[1];
            facts = { pages: pageCount(markdown), summaryLines: summary ? paragraphLines(summary) : 0 };
        } catch (_) { /* leave unknown */ }
        pageCache.set(key, facts);
        if (pageCache.size > 5000) pageCache.delete(pageCache.keys().next().value);
    }
    return pageCache.get(key);
}
const resumePagesOf = row => resumeFactsOf(row).pages;
// A draft breaks the resume rules when it runs past one page or its summary is longer than four lines.
// A Career Ops draft built before the resume reader was fixed can have scrambled experience: rebuild it from the stored resume text.
const readerOutdated = row => {
    if (!String(row.quality_notes || '').startsWith('{"source":"career-ops"')) return false;
    try { return JSON.parse(row.quality_notes).reader !== READER_VERSION; } catch (_) { return false; }
};
const withFacts = row => { const facts = resumeFactsOf(row); return { ...row, resumePages: facts.pages, resumeSummaryLines: facts.summaryLines, outdatedReader: readerOutdated(row) }; };
const tooLong = row => ['ready_to_submit', 'action_required'].includes(row.status) && (row.resumePages > 1 || row.resumeSummaryLines > RESUME_LIMITS.summaryLines || row.outdatedReader) && !String(row.error || '').startsWith(REWRITE_FAILED);
const needsRewrite = row => allowsCareerOpsRewrite(row) && (tooLong(row) || (row.status === 'needs_review' && !String(row.error || '').startsWith(REWRITE_FAILED))
    || (['tailoring', 'verifying'].includes(row.status) && Date.now() - new Date(row.updated_at).getTime() > REWRITE_AFTER_MINUTES * 60000 && !String(row.error || '').startsWith(REWRITE_FAILED)));

async function autoRewriteApplications(username) {
    if (!careerOps) return;
    const rows = (await pool.query(
        `SELECT id,status,error,updated_at,quality_score,tailored_resume,resume_version,quality_notes,apply_mode FROM job_applications
         WHERE username=$1 AND status IN ('needs_review','tailoring','verifying','ready_to_submit','action_required') ORDER BY updated_at LIMIT 80`, [username]
    )).rows.map(withFacts).filter(row => needsRewrite(row) && !applicationsBeingRewritten.has(row.id) && !applicationsBeingSynced.has(row.id));
    let rewritten = 0;
    for (const row of rows) {
        applicationsBeingRewritten.add(row.id);
        try {
            const reason = ['ready_to_submit', 'action_required'].includes(row.status)
                ? (row.resumePages > 1 ? `its resume ran to ${row.resumePages} pages and a resume must be one page` : row.resumeSummaryLines > RESUME_LIMITS.summaryLines ? `its summary ran to ${row.resumeSummaryLines} lines and a summary must be at most ${RESUME_LIMITS.summaryLines}` : 'Career Ops now builds resumes and cover letters to the latest recruiter rules and rebuilt this draft')
                : row.status === 'needs_review'
                    ? `Hagent's review${row.quality_score != null ? ` scored it ${row.quality_score}/100 and` : ''} asked for changes`
                    : 'Hagent had not finished it';
            await careerOps.rewriteApplication(username, row.id, reason, { includeReady: true });
            rewritten += 1;
        } catch (error) {
            await pool.query('UPDATE job_applications SET error=$2 WHERE id=$1 AND username=$3', [row.id, `${REWRITE_FAILED}: ${error.message}`.slice(0, 500), username]).catch(() => {});
        } finally { applicationsBeingRewritten.delete(row.id); }
    }
    if (rewritten) {
        await notifyUser(username, 'applications_rewritten', `Career Ops rewrote ${rewritten} application${rewritten === 1 ? '' : 's'}`,
            'They were stuck or needed changes, so fact-checked drafts were prepared. Find them under Ready to submit, review them, then apply.', '/jobs#applications').catch(() => {});
    }
}

app.post('/api/jobs/applications/:id/rewrite', requireAuth, asyncRoute(async (req, res) => {
    try {
        res.json(await careerOps.rewriteApplication(req.jobUsername, Number(req.params.id), 'you asked for a rewrite', { includeReady: true }));
    } catch (error) {
        if (error.statusCode) return res.status(error.statusCode).json({ error: error.message });
        throw error;
    }
}));

app.get('/api/jobs/applications', requireAuth, asyncRoute(async (req, res) => {
    await careerOps?.schemaReady; // the result query joins job_evaluations
    const rows = (await pool.query(
        `SELECT a.id,a.job_id,a.status,a.tailored_resume,a.cover_letter,a.resume_version,a.cover_letter_version,a.quality_score,a.quality_verdict,
                a.apply_mode,a.resume_hash,a.batch_id,a.resume_filename,
                a.quality_notes,a.requires_login,a.submission_mode,a.submission_provider,a.confirmation_reference,
                a.error,a.created_at,a.updated_at,a.applied_at,
                p.title,p.company,p.location,p.apply_url AS "applyUrl",p.source,p.posted_at AS "postedAt",
                e.score::float AS "coScore",e.verdict AS "coVerdict",e.legitimacy_tier AS "coTier",e.coverage AS "coCoverage",
                e.missing AS "coMissing", (e.tailored IS NOT NULL) AS "coHasResume"
         FROM job_applications a JOIN job_postings p ON p.id=a.job_id
         LEFT JOIN job_evaluations e ON e.username=a.username AND e.job_id=a.job_id
         WHERE a.username=$1 ORDER BY a.updated_at DESC`, [req.jobUsername]
    )).rows;
    // What is being worked on right now, so the page never presents unfinished scores as final.
    const processingOf = row => !['needs_review', 'tailoring', 'verifying'].includes(row.status) ? null
        : (applicationsBeingRewritten.has(row.id) || needsRewrite(row)) ? 'rewriting'
        : row.status === 'tailoring' || applicationsBeingSynced.has(row.id) ? 'preparing' : row.status === 'verifying' ? 'reviewing' : null;
    const withPages = rows.map(withFacts);
    const processingOfRow = row => (allowsCareerOpsRewrite(row) && tooLong(row) && !applicationsBeingSynced.has(row.id)) ? 'rewriting' : processingOf(row);
    const withProcessing = withPages.map(row => ({ ...row, processing: processingOfRow(row) }));
    const scoring = !!careerOps?.isScoring(req.jobUsername);
    const syncing = rows.some(row => ['tailoring', 'verifying'].includes(row.status));
    if (syncing) syncPendingApplications(req.jobUsername).catch(error => console.error('application sync failed:', error.message));
    const rewriting = withPages.some(needsRewrite);
    if (rewriting) autoRewriteApplications(req.jobUsername).catch(error => console.error('application rewrite failed:', error.message));
    res.json({ applications: withProcessing, working: syncing || rewriting || scoring, scoring });
}));

app.post('/api/jobs/applications/:id/submit', requireAuth, asyncRoute(async (req, res) => {
    const outcome = await submitApplication(Number(req.params.id), req.jobUsername);
    res.status(outcome.status === 'applied' ? 200 : 202).json(outcome);
}));

app.get('/api/jobs/applications/:id/events', requireAuth, asyncRoute(async (req, res) => {
    const result = await pool.query(
        `SELECT e.id,e.event_type AS "eventType",e.detail,e.created_at AS "createdAt"
         FROM job_application_events e JOIN job_applications a ON a.id=e.application_id
         WHERE e.application_id=$1 AND a.username=$2 ORDER BY e.created_at`,
        [req.params.id, req.jobUsername]
    );
    res.json({ events: result.rows });
}));

app.post('/api/jobs/applications/:id/action-required', requireAuth, asyncRoute(async (req, res) => {
    const reason = String(req.body?.reason || 'login_required');
    const result = await pool.query(
        `UPDATE job_applications SET status='action_required',requires_login=$3,
         quality_notes=COALESCE(quality_notes,'') || $4,updated_at=now()
         WHERE id=$1 AND username=$2 RETURNING *`,
        [req.params.id, req.jobUsername, reason === 'login_required', `\nAction required: ${reason}`]
    );
    if (!result.rows.length) return res.status(404).json({ error: 'Application not found.' });
    const job = await pool.query('SELECT p.title,p.apply_url FROM job_postings p JOIN job_applications a ON a.job_id=p.id WHERE a.id=$1', [req.params.id]);
    await notifyUser(req.jobUsername, 'action_required', `Action needed: ${job.rows[0]?.title || 'application'}`, `The application needs your attention: ${reason.replaceAll('_', ' ')}.`, job.rows[0]?.apply_url || '/jobs#applications');
    res.json({ application: result.rows[0] });
}));

app.post('/api/jobs/applications/:id/applied', requireAuth, asyncRoute(async (req, res) => {
    const result = await pool.query(
        `UPDATE job_applications SET status='applied',applied_at=now(),updated_at=now()
         WHERE id=$1 AND username=$2 AND status IN ('ready_to_submit','action_required') RETURNING *`,
        [req.params.id, req.jobUsername]
    );
    if (!result.rows.length) return res.status(409).json({ error: 'Application is not ready to mark as applied.' });
    await notifyUser(req.jobUsername, 'application_submitted', 'Application marked as submitted', 'The application has moved to Applied jobs.', '/jobs#applications');
    res.json({ application: result.rows[0] });
}));

// Resume and cover letter downloads: ?format=pdf, docx or md (Markdown stays the default for older links).
function sendDocument(res, { markdown, format, baseName }) {
    const file = renderDocument({ markdown, format: format || 'md', baseName });
    if (!file) return res.status(400).json({ error: 'Choose pdf, docx or md.' });
    res.set('X-Content-Type-Options', 'nosniff');
    res.attachment(file.filename).type(file.contentType).send(file.buffer);
}

async function documentFor(req, column, versionColumn) {
    const result = await pool.query(
        `SELECT a.${column} AS markdown, a.${versionColumn} AS version, p.title, p.company, j.full_name
         FROM job_applications a JOIN job_postings p ON p.id=a.job_id LEFT JOIN job_profiles j ON j.username=a.username
         WHERE a.id=$1 AND a.username=$2`,
        [req.params.id, req.jobUsername]
    );
    return result.rows[0] || null;
}

app.get('/api/jobs/applications/:id/resume', requireAuth, asyncRoute(async (req, res) => {
    const row = await documentFor(req, 'tailored_resume', 'resume_version');
    if (row?.markdown) {
        return sendDocument(res, { markdown: row.markdown, format: req.query.format, baseName: [row.full_name, 'Resume', row.company || row.title, `v${row.version}`].filter(Boolean).join(' - ') });
    }
    const file = await pool.query(
        `SELECT v.file_bytes, v.original_filename, v.content_type
         FROM job_applications a JOIN resume_versions v ON v.id = a.resume_version_id
         WHERE a.id=$1 AND a.username=$2`,
        [req.params.id, req.jobUsername]
    );
    const stored = file.rows[0];
    if (!stored?.file_bytes) return res.status(404).json({ error: 'Stored resume is not available.' });
    res.set('X-Content-Type-Options', 'nosniff');
    res.attachment(stored.original_filename || 'resume').type(stored.content_type || 'application/octet-stream').send(stored.file_bytes);
}));

app.get('/api/jobs/applications/:id/cover-letter', requireAuth, asyncRoute(async (req, res) => {
    const row = await documentFor(req, 'cover_letter', 'cover_letter_version');
    if (!row || !row.markdown) return res.status(404).json({ error: 'Cover letter is not ready.' });
    sendDocument(res, { markdown: row.markdown, format: req.query.format, baseName: [row.full_name, 'Cover letter', row.company || row.title, `v${row.version}`].filter(Boolean).join(' - ') });
}));

app.get('/api/jobs/messages', requireAuth, asyncRoute(async (req, res) => {
    const result = await pool.query(
        `SELECT m.id,m.application_id AS "applicationId",m.direction,m.sender,m.subject,m.body,
                m.read_at AS "readAt",m.created_at AS "createdAt",p.title,p.company
         FROM job_messages m LEFT JOIN job_applications a ON a.id=m.application_id
         LEFT JOIN job_postings p ON p.id=a.job_id
         WHERE m.username=$1 ORDER BY m.created_at DESC LIMIT 200`, [req.jobUsername]
    );
    res.json({ messages: result.rows });
}));

app.post('/api/jobs/messages/:id/read', requireAuth, asyncRoute(async (req, res) => {
    await pool.query('UPDATE job_messages SET read_at=COALESCE(read_at,now()) WHERE id=$1 AND username=$2', [req.params.id, req.jobUsername]);
    res.json({ ok: true });
}));

app.get('/api/jobs/notifications', requireAuth, asyncRoute(async (req, res) => {
    // Due follow-ups from Career Ops appear in the Action Center (checked at most every few minutes per user).
    if (careerOps) await careerOps.syncAlerts(req.jobUsername).catch(error => console.error('Career Ops alerts failed:', error.message));
    // Weekly check of GitHub / portfolio for new projects; runs in the background and never delays the response.
    profileSources?.maybeAutoCheck(req.jobUsername).catch(error => console.error('Profile source check failed:', error.message));
    const result = await pool.query(
        `SELECT id,kind,title,body,link,read_at AS "readAt",created_at AS "createdAt"
         FROM job_notifications WHERE username=$1 ORDER BY created_at DESC LIMIT 100`, [req.jobUsername]
    );
    res.json({ notifications: result.rows });
}));

app.post('/api/jobs/notifications/:id/read', requireAuth, asyncRoute(async (req, res) => {
    await pool.query('UPDATE job_notifications SET read_at=COALESCE(read_at,now()) WHERE id=$1 AND username=$2', [req.params.id, req.jobUsername]);
    res.json({ ok: true });
}));

app.post('/api/jobs/notifications/read-all', requireAuth, asyncRoute(async (req, res) => {
    await pool.query('UPDATE job_notifications SET read_at=COALESCE(read_at,now()) WHERE username=$1', [req.jobUsername]);
    res.json({ ok: true });
}));

app.get('/api/jobs/dashboard', requireAuth, asyncRoute(async (req, res) => {
    const result = await pool.query(
        `SELECT
          (SELECT count(*)::int FROM job_saved_jobs WHERE username=$1) AS saved,
          (SELECT count(*)::int FROM job_applications WHERE username=$1 AND status <> 'applied') AS active,
          (SELECT count(*)::int FROM job_applications WHERE username=$1 AND status = 'ready_to_submit') AS ready,
          (SELECT count(*)::int FROM job_applications WHERE username=$1 AND status IN ('action_required','needs_review')) AS needs,
          (SELECT count(*)::int FROM job_applications WHERE username=$1 AND status = 'applied') AS applied,
          (SELECT count(*)::int FROM job_interviews WHERE username=$1 AND status='scheduled' AND scheduled_at >= now()) AS interviews,
          (SELECT count(*)::int FROM job_messages WHERE username=$1 AND read_at IS NULL) AS unread,
          (SELECT count(*)::int FROM job_offers WHERE username=$1 AND status='considering') AS offers`,
        [req.jobUsername]
    );
    const summary = result.rows[0];
    // Career Ops KPIs (strong jobs not started yet, follow-ups due); the other tiles still work if this fails.
    if (careerOps) Object.assign(summary, await careerOps.dashboardStats(req.jobUsername).catch(() => ({})));
    res.json({ summary });
}));

app.get('/api/jobs/saved', requireAuth, asyncRoute(async (req, res) => {
    const result = await pool.query(
        `SELECT p.id,p.title,p.company,p.location,p.apply_url AS "applyUrl",p.source,p.posted_at AS "postedAt",s.created_at AS "savedAt"
         FROM job_saved_jobs s JOIN job_postings p ON p.id=s.job_id WHERE s.username=$1 ORDER BY s.created_at DESC`,
        [req.jobUsername]
    );
    res.json({ jobs: result.rows });
}));

app.put('/api/jobs/saved/:jobId', requireAuth, asyncRoute(async (req, res) => {
    const found = await pool.query('SELECT 1 FROM job_postings WHERE id=$1', [req.params.jobId]);
    if (!found.rows.length) return res.status(404).json({ error: 'Job not found.' });
    await pool.query('INSERT INTO job_saved_jobs(username,job_id) VALUES($1,$2) ON CONFLICT DO NOTHING', [req.jobUsername, req.params.jobId]);
    await pool.query('DELETE FROM job_hidden_jobs WHERE username=$1 AND job_id=$2', [req.jobUsername, req.params.jobId]);
    res.json({ saved: true });
}));

app.delete('/api/jobs/saved/:jobId', requireAuth, asyncRoute(async (req, res) => {
    await pool.query('DELETE FROM job_saved_jobs WHERE username=$1 AND job_id=$2', [req.jobUsername, req.params.jobId]);
    res.json({ saved: false });
}));

app.put('/api/jobs/hidden/:jobId', requireAuth, asyncRoute(async (req, res) => {
    const reason = String(req.body?.reason || '').trim().slice(0, 500) || null;
    await pool.query('INSERT INTO job_hidden_jobs(username,job_id,reason) VALUES($1,$2,$3) ON CONFLICT(username,job_id) DO UPDATE SET reason=$3,created_at=now()', [req.jobUsername, req.params.jobId, reason]);
    await pool.query('DELETE FROM job_saved_jobs WHERE username=$1 AND job_id=$2', [req.jobUsername, req.params.jobId]);
    res.json({ hidden: true });
}));

app.get('/api/jobs/searches', requireAuth, asyncRoute(async (req, res) => {
    const result = await pool.query('SELECT id,name,query,location,filters,alerts_enabled AS "alertsEnabled",created_at AS "createdAt" FROM job_saved_searches WHERE username=$1 ORDER BY created_at DESC', [req.jobUsername]);
    res.json({ searches: result.rows });
}));

app.post('/api/jobs/searches', requireAuth, asyncRoute(async (req, res) => {
    const name = String(req.body?.name || '').trim().slice(0, 100);
    if (!name) return res.status(400).json({ error: 'Search name is required.' });
    const result = await pool.query(
        `INSERT INTO job_saved_searches(username,name,query,location,filters,alerts_enabled)
         VALUES($1,$2,$3,$4,$5,$6) RETURNING id,name,query,location,filters,alerts_enabled AS "alertsEnabled"`,
        [req.jobUsername, name, String(req.body?.query || '').trim().slice(0, 200) || null,
            String(req.body?.location || '').trim().slice(0, 100) || null, req.body?.filters || {}, req.body?.alertsEnabled !== false]
    );
    res.status(201).json({ search: result.rows[0] });
}));

app.delete('/api/jobs/searches/:id', requireAuth, asyncRoute(async (req, res) => {
    await pool.query('DELETE FROM job_saved_searches WHERE id=$1 AND username=$2', [req.params.id, req.jobUsername]);
    res.json({ ok: true });
}));

app.get('/api/jobs/alerts', requireAuth, asyncRoute(async (req, res) => {
    const result = await pool.query(
        `SELECT email_enabled AS "emailEnabled",application_updates AS "applicationUpdates",
         recruiter_messages AS "recruiterMessages",interview_reminders AS "interviewReminders",
         digest_frequency AS "digestFrequency" FROM job_alert_settings WHERE username=$1`, [req.jobUsername]
    );
    res.json({ settings: result.rows[0] || { emailEnabled: true, applicationUpdates: true, recruiterMessages: true, interviewReminders: true, digestFrequency: 'daily' } });
}));

app.put('/api/jobs/alerts', requireAuth, asyncRoute(async (req, res) => {
    const frequency = ['instant', 'daily', 'weekly', 'off'].includes(req.body?.digestFrequency) ? req.body.digestFrequency : 'daily';
    const result = await pool.query(
        `INSERT INTO job_alert_settings(username,email_enabled,application_updates,recruiter_messages,interview_reminders,digest_frequency)
         VALUES($1,$2,$3,$4,$5,$6) ON CONFLICT(username) DO UPDATE SET email_enabled=$2,application_updates=$3,
         recruiter_messages=$4,interview_reminders=$5,digest_frequency=$6,updated_at=now()
         RETURNING email_enabled AS "emailEnabled",application_updates AS "applicationUpdates",recruiter_messages AS "recruiterMessages",
         interview_reminders AS "interviewReminders",digest_frequency AS "digestFrequency"`,
        [req.jobUsername, req.body?.emailEnabled !== false, req.body?.applicationUpdates !== false,
            req.body?.recruiterMessages !== false, req.body?.interviewReminders !== false, frequency]
    );
    res.json({ settings: result.rows[0] });
}));

const PROFILE_ITEM_KINDS = new Set(['experience', 'education', 'certification', 'project', 'volunteering', 'language', 'reference']);
app.get('/api/jobs/profile-items', requireAuth, asyncRoute(async (req, res) => {
    const result = await pool.query(
        `SELECT id,kind,title,organization,start_date AS "startDate",end_date AS "endDate",description,metadata,
         created_at AS "createdAt" FROM job_profile_items WHERE username=$1 ORDER BY kind,start_date DESC NULLS LAST,created_at DESC`, [req.jobUsername]
    );
    res.json({ items: result.rows });
}));

app.post('/api/jobs/profile-items', requireAuth, asyncRoute(async (req, res) => {
    const kind = String(req.body?.kind || ''); const title = String(req.body?.title || '').trim().slice(0, 200);
    if (!PROFILE_ITEM_KINDS.has(kind) || !title) return res.status(400).json({ error: 'A valid profile item type and title are required.' });
    const result = await pool.query(
        `INSERT INTO job_profile_items(username,kind,title,organization,start_date,end_date,description,metadata)
         VALUES($1,$2,$3,$4,$5,$6,$7,$8) RETURNING *`,
        [req.jobUsername, kind, title, String(req.body?.organization || '').trim().slice(0, 200) || null,
            req.body?.startDate || null, req.body?.endDate || null, String(req.body?.description || '').trim().slice(0, 5000) || null, req.body?.metadata || {}]
    );
    res.status(201).json({ item: result.rows[0] });
}));

app.delete('/api/jobs/profile-items/:id', requireAuth, asyncRoute(async (req, res) => {
    await pool.query('DELETE FROM job_profile_items WHERE id=$1 AND username=$2', [req.params.id, req.jobUsername]);
    res.json({ ok: true });
}));

app.get('/api/jobs/interviews', requireAuth, asyncRoute(async (req, res) => {
    const result = await pool.query(
        `SELECT i.id,i.application_id AS "applicationId",i.scheduled_at AS "scheduledAt",i.duration_minutes AS "durationMinutes",
         i.format,i.location_or_url AS "locationOrUrl",i.contact_name AS "contactName",i.notes,i.status,p.title,p.company
         FROM job_interviews i LEFT JOIN job_applications a ON a.id=i.application_id LEFT JOIN job_postings p ON p.id=a.job_id
         WHERE i.username=$1 ORDER BY i.scheduled_at`, [req.jobUsername]
    ); res.json({ interviews: result.rows });
}));

app.post('/api/jobs/interviews', requireAuth, asyncRoute(async (req, res) => {
    if (!req.body?.scheduledAt || Number.isNaN(Date.parse(req.body.scheduledAt))) return res.status(400).json({ error: 'A valid interview date is required.' });
    const result = await pool.query(
        `INSERT INTO job_interviews(username,application_id,scheduled_at,duration_minutes,format,location_or_url,contact_name,notes)
         VALUES($1,$2,$3,$4,$5,$6,$7,$8) RETURNING *`,
        [req.jobUsername, req.body?.applicationId || null, req.body.scheduledAt, Math.min(480, Math.max(10, Number(req.body?.durationMinutes || 30))),
            ['video', 'phone', 'onsite'].includes(req.body?.format) ? req.body.format : 'video', String(req.body?.locationOrUrl || '').slice(0, 1000) || null,
            String(req.body?.contactName || '').slice(0, 200) || null, String(req.body?.notes || '').slice(0, 5000) || null]
    );
    await notifyUser(req.jobUsername, 'interview', 'Interview scheduled', `${new Date(req.body.scheduledAt).toLocaleString()} · ${result.rows[0].format}`, result.rows[0].location_or_url || '/jobs#schedule');
    res.status(201).json({ interview: result.rows[0] });
}));

app.patch('/api/jobs/interviews/:id', requireAuth, asyncRoute(async (req, res) => {
    const status = String(req.body?.status || '');
    if (!['scheduled', 'completed', 'cancelled'].includes(status)) return res.status(400).json({ error: 'Invalid interview status.' });
    const result = await pool.query(
        'UPDATE job_interviews SET status=$3 WHERE id=$1 AND username=$2 RETURNING id,status',
        [req.params.id, req.jobUsername, status]
    );
    if (!result.rows.length) return res.status(404).json({ error: 'Interview not found.' });
    res.json({ interview: result.rows[0] });
}));

app.delete('/api/jobs/interviews/:id', requireAuth, asyncRoute(async (req, res) => {
    await pool.query('DELETE FROM job_interviews WHERE id=$1 AND username=$2', [req.params.id, req.jobUsername]);
    res.json({ ok: true });
}));

app.get('/api/jobs/offers', requireAuth, asyncRoute(async (req, res) => {
    const result = await pool.query('SELECT id,application_id AS "applicationId",company,title,salary,currency,deadline,status,notes,created_at AS "createdAt" FROM job_offers WHERE username=$1 ORDER BY created_at DESC', [req.jobUsername]);
    res.json({ offers: result.rows });
}));

app.post('/api/jobs/offers', requireAuth, asyncRoute(async (req, res) => {
    const company = String(req.body?.company || '').trim().slice(0, 200); const title = String(req.body?.title || '').trim().slice(0, 200);
    if (!company || !title) return res.status(400).json({ error: 'Company and title are required.' });
    const result = await pool.query(
        `INSERT INTO job_offers(username,application_id,company,title,salary,deadline,notes) VALUES($1,$2,$3,$4,$5,$6,$7) RETURNING *`,
        [req.jobUsername, req.body?.applicationId || null, company, title, req.body?.salary || null, req.body?.deadline || null, String(req.body?.notes || '').slice(0, 5000) || null]
    );
    await notifyUser(req.jobUsername, 'offer', `Offer added: ${title} at ${company}`, req.body?.deadline ? `Decision deadline: ${req.body.deadline}` : 'Review the offer in your career workspace.', '/jobs#schedule');
    res.status(201).json({ offer: result.rows[0] });
}));

app.patch('/api/jobs/offers/:id', requireAuth, asyncRoute(async (req, res) => {
    const status = String(req.body?.status || '');
    if (!['considering', 'accepted', 'declined', 'expired'].includes(status)) return res.status(400).json({ error: 'Invalid offer status.' });
    const result = await pool.query(
        'UPDATE job_offers SET status=$3 WHERE id=$1 AND username=$2 RETURNING id,status',
        [req.params.id, req.jobUsername, status]
    );
    if (!result.rows.length) return res.status(404).json({ error: 'Offer not found.' });
    res.json({ offer: result.rows[0] });
}));

app.delete('/api/jobs/offers/:id', requireAuth, asyncRoute(async (req, res) => {
    await pool.query('DELETE FROM job_offers WHERE id=$1 AND username=$2', [req.params.id, req.jobUsername]);
    res.json({ ok: true });
}));

app.get('/api/jobs/events', requireAuth, asyncRoute(async (req, res) => {
    const result = await pool.query('SELECT id,title,organizer,starts_at AS "startsAt",location_or_url AS "locationOrUrl",event_type AS "eventType",notes FROM job_events WHERE username=$1 ORDER BY starts_at', [req.jobUsername]);
    res.json({ events: result.rows });
}));

app.post('/api/jobs/events', requireAuth, asyncRoute(async (req, res) => {
    const title = String(req.body?.title || '').trim().slice(0, 200);
    if (!title || !req.body?.startsAt || Number.isNaN(Date.parse(req.body.startsAt))) return res.status(400).json({ error: 'Event title and date are required.' });
    const result = await pool.query(
        `INSERT INTO job_events(username,title,organizer,starts_at,location_or_url,event_type,notes) VALUES($1,$2,$3,$4,$5,$6,$7) RETURNING *`,
        [req.jobUsername, title, String(req.body?.organizer || '').slice(0, 200) || null, req.body.startsAt,
            String(req.body?.locationOrUrl || '').slice(0, 1000) || null, String(req.body?.eventType || 'networking').slice(0, 20), String(req.body?.notes || '').slice(0, 5000) || null]
    ); res.status(201).json({ event: result.rows[0] });
}));

app.delete('/api/jobs/events/:id', requireAuth, asyncRoute(async (req, res) => {
    await pool.query('DELETE FROM job_events WHERE id=$1 AND username=$2', [req.params.id, req.jobUsername]);
    res.json({ ok: true });
}));

app.get('/api/jobs/company-reviews', requireAuth, asyncRoute(async (req, res) => {
    const result = await pool.query('SELECT id,company,rating,title,review,anonymous,created_at AS "createdAt" FROM job_company_reviews WHERE username=$1 ORDER BY created_at DESC', [req.jobUsername]);
    res.json({ reviews: result.rows });
}));

app.post('/api/jobs/company-reviews', requireAuth, asyncRoute(async (req, res) => {
    const company = String(req.body?.company || '').trim().slice(0, 200); const rating = Number(req.body?.rating);
    if (!company || !Number.isInteger(rating) || rating < 1 || rating > 5) return res.status(400).json({ error: 'Company and a 1–5 rating are required.' });
    const result = await pool.query(
        'INSERT INTO job_company_reviews(username,company,rating,title,review,anonymous) VALUES($1,$2,$3,$4,$5,$6) RETURNING *',
        [req.jobUsername, company, rating, String(req.body?.title || '').slice(0, 200) || null, String(req.body?.review || '').slice(0, 5000) || null, req.body?.anonymous !== false]
    ); res.status(201).json({ review: result.rows[0] });
}));

app.delete('/api/jobs/company-reviews/:id', requireAuth, asyncRoute(async (req, res) => {
    await pool.query('DELETE FROM job_company_reviews WHERE id=$1 AND username=$2', [req.params.id, req.jobUsername]);
    res.json({ ok: true });
}));

app.get('/api/jobs/answer-library', requireAuth, asyncRoute(async (req, res) => {
    const result = await pool.query('SELECT id,question,answer,answer_type AS "answerType",approved_for_auto_apply AS "approvedForAutoApply",updated_at AS "updatedAt" FROM job_answer_library WHERE username=$1 ORDER BY updated_at DESC', [req.jobUsername]);
    res.json({ answers: result.rows });
}));

app.post('/api/jobs/answer-library', requireAuth, asyncRoute(async (req, res) => {
    const question = String(req.body?.question || '').trim().slice(0, 500); const answer = String(req.body?.answer || '').trim().slice(0, 5000);
    if (!question || !answer) return res.status(400).json({ error: 'Question and answer are required.' });
    const result = await pool.query(
        `INSERT INTO job_answer_library(username,question,answer,answer_type,approved_for_auto_apply) VALUES($1,$2,$3,$4,$5)
         ON CONFLICT(username,question) DO UPDATE SET answer=$3,answer_type=$4,approved_for_auto_apply=$5,updated_at=now() RETURNING *`,
        [req.jobUsername, question, answer, String(req.body?.answerType || 'general').slice(0, 20), Boolean(req.body?.approvedForAutoApply)]
    ); res.status(201).json({ answer: result.rows[0] });
}));

app.delete('/api/jobs/answer-library/:id', requireAuth, asyncRoute(async (req, res) => {
    await pool.query('DELETE FROM job_answer_library WHERE id=$1 AND username=$2', [req.params.id, req.jobUsername]);
    res.json({ ok: true });
}));

const FOCUS_STAGES = new Set(['saved', 'preparing', 'applied', 'recruiter_contact', 'interview', 'offer']);
app.get('/api/jobs/focus', requireAuth, asyncRoute(async (req, res) => {
    const result = await pool.query(
        `SELECT f.job_id AS id,f.priority,f.stage,f.next_follow_up AS "nextFollowUp",f.contact_name AS "contactName",
         f.contact_method AS "contactMethod",f.notes,p.title,p.company,p.location,p.apply_url AS "applyUrl",
         a.id AS "applicationId",a.status AS "applicationStatus",
         (SELECT count(*)::int FROM job_interview_prep t WHERE t.username=f.username AND t.job_id=f.job_id) AS "prepTotal",
         (SELECT count(*)::int FROM job_interview_prep t WHERE t.username=f.username AND t.job_id=f.job_id AND t.completed=true) AS "prepCompleted"
         FROM job_focus_plans f JOIN job_postings p ON p.id=f.job_id
         LEFT JOIN job_applications a ON a.username=f.username AND a.job_id=f.job_id
         WHERE f.username=$1 ORDER BY f.priority DESC,f.next_follow_up NULLS LAST,f.updated_at DESC`,
        [req.jobUsername]
    );
    res.json({ jobs: result.rows });
}));

app.put('/api/jobs/focus/:jobId', requireAuth, asyncRoute(async (req, res) => {
    const found = await pool.query('SELECT title,company,apply_url FROM job_postings WHERE id=$1', [req.params.jobId]);
    if (!found.rows.length) return res.status(404).json({ error: 'Job not found.' });
    const stage = FOCUS_STAGES.has(req.body?.stage) ? req.body.stage : 'saved';
    const priority = Math.min(3, Math.max(1, Number(req.body?.priority || 1)));
    const nextFollowUp = req.body?.nextFollowUp && !Number.isNaN(Date.parse(req.body.nextFollowUp)) ? req.body.nextFollowUp : null;
    const result = await pool.query(
        `INSERT INTO job_focus_plans(username,job_id,priority,stage,next_follow_up,contact_name,contact_method,notes)
         VALUES($1,$2,$3,$4,$5,$6,$7,$8) ON CONFLICT(username,job_id) DO UPDATE SET priority=$3,stage=$4,
         next_follow_up=$5,contact_name=$6,contact_method=$7,notes=$8,updated_at=now()
         RETURNING job_id AS id,priority,stage,next_follow_up AS "nextFollowUp"`,
        [req.jobUsername, req.params.jobId, priority, stage, nextFollowUp,
            String(req.body?.contactName || '').trim().slice(0, 200) || null,
            String(req.body?.contactMethod || '').trim().slice(0, 500) || null,
            String(req.body?.notes || '').trim().slice(0, 5000) || null]
    );
    await pool.query('INSERT INTO job_saved_jobs(username,job_id) VALUES($1,$2) ON CONFLICT DO NOTHING', [req.jobUsername, req.params.jobId]);
    if (nextFollowUp) {
        await notifyUser(req.jobUsername, 'follow_up', `Follow up: ${found.rows[0].title}`, `${found.rows[0].company || 'Employer'} · planned for ${new Date(nextFollowUp).toLocaleString()}`, found.rows[0].apply_url);
    }
    res.json({ focus: result.rows[0] });
}));

app.delete('/api/jobs/focus/:jobId', requireAuth, asyncRoute(async (req, res) => {
    await pool.query('DELETE FROM job_focus_plans WHERE username=$1 AND job_id=$2', [req.jobUsername, req.params.jobId]);
    res.json({ ok: true });
}));

app.post('/api/jobs/focus/:jobId/follow-up', requireAuth, asyncRoute(async (req, res) => {
    const result = await pool.query(
        `UPDATE job_focus_plans SET stage='recruiter_contact',next_follow_up=NULL,updated_at=now()
         WHERE username=$1 AND job_id=$2 RETURNING job_id`, [req.jobUsername, req.params.jobId]
    );
    if (!result.rows.length) return res.status(404).json({ error: 'Focused job not found.' });
    res.json({ ok: true });
}));

app.get('/api/jobs/focus/:jobId/prep', requireAuth, asyncRoute(async (req, res) => {
    const result = await pool.query(
        'SELECT id,category,title,completed FROM job_interview_prep WHERE username=$1 AND job_id=$2 ORDER BY id',
        [req.jobUsername, req.params.jobId]
    );
    res.json({ tasks: result.rows });
}));

app.post('/api/jobs/focus/:jobId/prep', requireAuth, asyncRoute(async (req, res) => {
    const job = await pool.query('SELECT title,company FROM job_postings WHERE id=$1', [req.params.jobId]);
    if (!job.rows.length) return res.status(404).json({ error: 'Job not found.' });
    const tasks = [
        ['research', `Research ${job.rows[0].company || 'the company'}, product, customers, and recent news`],
        ['requirements', `Map your verified experience to the key requirements for ${job.rows[0].title}`],
        ['stories', 'Prepare five concise STAR stories with measurable outcomes'],
        ['technical', 'Practice the role-specific technical topics and one realistic exercise'],
        ['questions', 'Write thoughtful questions for the recruiter, hiring manager, and team'],
        ['practice', 'Complete a timed mock interview and improve weak answers'],
        ['logistics', 'Confirm format, time zone, location or video link, and interviewer names'],
    ];
    for (const [category, title] of tasks) {
        await pool.query(
            'INSERT INTO job_interview_prep(username,job_id,category,title) VALUES($1,$2,$3,$4) ON CONFLICT DO NOTHING',
            [req.jobUsername, req.params.jobId, category, title]
        );
    }
    const result = await pool.query('SELECT id,category,title,completed FROM job_interview_prep WHERE username=$1 AND job_id=$2 ORDER BY id', [req.jobUsername, req.params.jobId]);
    res.status(201).json({ tasks: result.rows });
}));

app.patch('/api/jobs/prep/:id', requireAuth, asyncRoute(async (req, res) => {
    const result = await pool.query(
        'UPDATE job_interview_prep SET completed=$3 WHERE id=$1 AND username=$2 RETURNING id,completed',
        [req.params.id, req.jobUsername, Boolean(req.body?.completed)]
    );
    if (!result.rows.length) return res.status(404).json({ error: 'Preparation task not found.' });
    res.json({ task: result.rows[0] });
}));

app.post('/api/jobs/reports', requireAuth, asyncRoute(async (req, res) => {
    const category = String(req.body?.category || '').trim().slice(0, 32);
    if (!category) return res.status(400).json({ error: 'Report category is required.' });
    const result = await pool.query('INSERT INTO job_reports(username,job_id,category,detail) VALUES($1,$2,$3,$4) RETURNING id,status',
        [req.jobUsername, req.body?.jobId || null, category, String(req.body?.detail || '').slice(0, 5000) || null]);
    res.status(201).json({ report: result.rows[0] });
}));

registerPasswordReset(app, { pool, ready });
profileSources = registerProfileSources(app, { pool, requireAuth, asyncRoute, ready });
careerOps = registerCareerOps(app, { pool, requireAuth, asyncRoute, ready, hooks: { recordApplicationEvent, notifyUser } });

app.use((error, _req, res, _next) => {
    if (error instanceof multer.MulterError) return res.status(400).json({ error: error.message });
    console.error('request failed:', error.message);
    res.status(500).json({ error: 'Unexpected server error.' });
});

const server = app.listen(PORT, () => console.log(`Job Portal listening on port ${PORT}`));

// Keeps drafts moving when nobody has the site open: every few minutes, for every user with unfinished applications, finish
// the Hagent sync and rebuild any draft that is out of date. It only prepares drafts. Nothing is ever submitted to an employer.
const BACKGROUND_MINUTES = Number(process.env.BACKGROUND_INTERVAL_MINUTES ?? 10);
let backgroundRunning = false;
async function backgroundTick() {
    if (backgroundRunning) return;
    backgroundRunning = true;
    try {
        const users = (await pool.query("SELECT DISTINCT username FROM job_applications WHERE status IN ('needs_review','tailoring','verifying','ready_to_submit','action_required')")).rows;
        for (const { username } of users) {
            await syncPendingApplications(username).catch(error => console.error('background sync failed:', error.message));
            await autoRewriteApplications(username).catch(error => console.error('background rewrite failed:', error.message));
        }
        const pendingBatches = await pool.query("SELECT id FROM application_batches WHERE status='running'");
        for (const row of pendingBatches.rows) await processBatch(row.id);
    } catch (error) { console.error('background tick failed:', error.message); } finally { backgroundRunning = false; }
}
const backgroundTimer = BACKGROUND_MINUTES > 0 && process.env.NODE_ENV !== 'test' ? setInterval(backgroundTick, BACKGROUND_MINUTES * 60000) : null;
if (backgroundTimer) { backgroundTimer.unref(); setTimeout(backgroundTick, 30000).unref(); }
const stopLinkChecker = process.env.NODE_ENV === 'test' ? () => {} : startLinkChecker(pool);

async function shutdown() {
    if (backgroundTimer) clearInterval(backgroundTimer);
    stopLinkChecker();
    jobService.stop();
    server.close(async () => { await pool.end(); process.exit(0); });
}
process.on('SIGTERM', shutdown);
process.on('SIGINT', shutdown);

module.exports = { app };
