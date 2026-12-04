'use strict';

const STOPWORDS = new Set([
    'the', 'a', 'an', 'is', 'are', 'was', 'were', 'and', 'or', 'for', 'with', 'on', 'in', 'at',
    'to', 'of', 'this', 'that', 'we', 'you', 'our', 'your', 'will', 'be', 'as', 'by', 'from', 'it',
    'its', 'their', 'job', 'role', 'work', 'team', 'years', 'year', 'using', 'including', 'required',
]);

function cleanText(value) {
    return String(value || '')
        .replace(/<script[\s\S]*?<\/script>/gi, ' ')
        .replace(/<style[\s\S]*?<\/style>/gi, ' ')
        .replace(/<[^>]+>/g, ' ')
        .replace(/&nbsp;|&#160;/gi, ' ')
        .replace(/&amp;/gi, '&')
        .replace(/&quot;/gi, '"')
        .replace(/&#39;|&apos;/gi, "'")
        .replace(/&lt;/gi, '<')
        .replace(/&gt;/gi, '>')
        .replace(/\s+/g, ' ')
        .trim();
}

function normalizeQuery(value) {
    return cleanText(value).toLowerCase();
}

// One- and two-letter tokens that are real role or skill words. Everything else that short is noise.
const SHORT_TOKENS = new Set(['ai', 'ba', 'bi', 'go', 'ml', 'qa', 'r', 'ui', 'ux']);

function tokens(value) {
    return new Set(normalizeQuery(value).replace(/[^a-z0-9+#.\s-]/g, ' ').split(/[\s/-]+/)
        .filter(word => (word.length > 2 || SHORT_TOKENS.has(word)) && !STOPWORDS.has(word)));
}

function intersectionRatio(needles, haystack) {
    if (!needles.size) return 0;
    let matches = 0;
    needles.forEach(token => { if (haystack.has(token)) matches += 1; });
    return matches / needles.size;
}

function stableHash(value) {
    let hash = 2166136261;
    for (const char of String(value || '')) {
        hash ^= char.charCodeAt(0);
        hash = Math.imul(hash, 16777619);
    }
    return (hash >>> 0).toString(36);
}

function canonicalizeUrl(value) {
    try {
        const url = new URL(String(value || ''));
        ['utm_source', 'utm_medium', 'utm_campaign', 'utm_term', 'utm_content', 'gh_src', 'lever-source']
            .forEach(key => url.searchParams.delete(key));
        url.hash = '';
        url.pathname = url.pathname === '/' ? '/' : url.pathname.replace(/\/+$/, '');
        return url.toString().replace(/\/$/, '').toLowerCase();
    } catch (_) {
        return String(value || '').trim().toLowerCase();
    }
}

function toInteger(value) {
    const number = Number(value);
    return Number.isFinite(number) && number > 0 ? Math.round(number) : null;
}

function normalizeWorkplace(job) {
    const explicit = normalizeQuery(job.workplaceType);
    if (explicit.includes('remote') || job.remote === true) return 'remote';
    if (explicit.includes('hybrid')) return 'hybrid';
    if (explicit.includes('onsite') || explicit.includes('on-site') || explicit.includes('on site')) return 'onsite';
    const text = `${job.title || ''} ${job.location || ''}`;
    if (/\bremote\b/i.test(text)) return 'remote';
    if (/\bhybrid\b/i.test(text)) return 'hybrid';
    if (/\bon-?site\b/i.test(text)) return 'onsite';
    return 'unknown';
}

function httpsUrl(value) {
    const url = String(value || '').trim();
    return /^https?:\/\//i.test(url) ? url : '';
}

function normalizeJob(raw) {
    const source = normalizeQuery(raw.source).replace(/[^a-z0-9_-]/g, '') || 'unknown';
    const title = cleanText(raw.title);
    const explicitJob = httpsUrl(raw.jobUrl || raw.job_url);
    const explicitApply = httpsUrl(raw.applyUrl || raw.url);
    const jobUrl = explicitJob || explicitApply;
    const applyUrl = explicitApply || explicitJob;
    if (!title || !jobUrl) return null;
    const company = cleanText(raw.company) || null;
    const location = cleanText(raw.location) || null;
    const sourceId = cleanText(raw.sourceId || raw.id || canonicalizeUrl(jobUrl));
    const id = `${source}:${sourceId}`.slice(0, 500);
    const canonicalKey = canonicalizeUrl(jobUrl) || normalizeQuery(`${company}|${title}|${location}`);
    const workplaceType = normalizeWorkplace(raw);
    return {
        id,
        source,
        sourceId,
        title,
        company,
        location,
        salaryMin: toInteger(raw.salaryMin),
        salaryMax: toInteger(raw.salaryMax),
        workplaceType,
        remote: workplaceType === 'remote',
        description: cleanText(raw.description).slice(0, 100000),
        jobUrl,
        applyUrl,
        canonicalKey: canonicalKey.slice(0, 1500),
        postedAt: raw.postedAt && !Number.isNaN(Date.parse(raw.postedAt)) ? new Date(raw.postedAt) : null,
        metadata: raw.metadata && typeof raw.metadata === 'object' ? raw.metadata : {},
    };
}

function parseAnnualSalary(compensation) {
    const summary = compensation?.summaryComponents || [];
    const components = summary.length ? summary : (compensation?.compensationTiers || []).flatMap(t => t.components || []);
    const salary = components.find(c => c.compensationType === 'Salary' && c.currencyCode === 'USD' && /YEAR/i.test(c.interval || ''));
    return { min: toInteger(salary?.minValue), max: toInteger(salary?.maxValue) };
}

function locationScore(preference, job) {
    const wanted = normalizeQuery(preference.location);
    if (!wanted || ['any', 'anywhere'].includes(wanted)) return 1;
    const actual = normalizeQuery(job.location);
    if (actual.includes(wanted) || wanted.includes(actual)) return 1;
    const wantedParts = tokens(wanted);
    return intersectionRatio(wantedParts, tokens(actual));
}

const EDUCATION_RANK = { any: 0, high_school: 1, associate: 2, bachelor: 3, master: 4, doctorate: 5 };

function detectEducationRequirement(text) {
    const value = normalizeQuery(text);
    const found = [];
    if (/high school|ged/.test(value)) found.push('high_school');
    if (/associate(?:'s)? degree/.test(value)) found.push('associate');
    if (/\bbachelors?\b|\bbachelor(?:'s)? degree|\bb\.s\.?\b|\bb\.a\.?\b/.test(value)) found.push('bachelor');
    if (/\bmasters?\b|\bmaster(?:'s)? degree|\bmsba\b|\bm\.s\.b\.a\.?\b|\bm\.s\.?\b|\bm\.a\.?\b|\bmba\b/.test(value)) found.push('master');
    if (/doctorate|doctoral|\bph\.?d\.?\b/.test(value)) found.push('doctorate');
    return found.sort((a, b) => EDUCATION_RANK[a] - EDUCATION_RANK[b])[0] || null;
}

function detectMinimumExperience(text) {
    const source = String(text || '');
    const pattern = /(?:at least|min(?:imum)?(?: of)?|requires?)?\s*(\d{1,2})(?:\+|\s*(?:-|to)\s*\d{1,2})?\s+(?:years?|yrs?)\b/gi;
    const hits = [];
    for (const match of source.matchAll(pattern)) {
        const lead = source.slice(Math.max(0, match.index - 24), match.index).toLowerCase();
        const benefit = /401k|401\(k\)|pto|vacation|parental|tenure|founded|\bago\b|years old|years of age/.test(lead);
        const requirement = /\b(experience|required|requires|minimum|at least)\b/i.test(match[0]);
        if (benefit && !requirement) continue;
        hits.push(Number(match[1]));
    }
    return hits.length ? Math.max(...hits) : null;
}

function detectEmploymentType(job) {
    const value = normalizeQuery(`${job.metadata?.employmentType || ''} ${job.metadata?.commitment || ''} ${job.title || ''}`);
    if (/intern/.test(value)) return 'internship';
    if (/contract|contractor|temporary|freelance/.test(value)) return 'contract';
    if (/part.?time/.test(value)) return 'part_time';
    if (/full.?time/.test(value)) return 'full_time';
    return null;
}

const SPONSORSHIP_REFUSAL = [
    /no (?:visa |h-?1b |h1b )?sponsorship/,
    /without (?:the need for )?(?:current or future )?(?:visa )?sponsorship/,
    /unable to (?:sponsor|provide (?:visa )?sponsorship)/,
    /cannot sponsor|can not sponsor|can't sponsor/,
    /\bnot sponsor/,
    /do(?:es)? not offer (?:visa )?sponsorship/,
    /will not sponsor/,
    /sponsorship (?:is |will )?not (?:be )?(?:available|provided|offered)/,
    /no h-?1b\b/,
    /no c2c\b/,
    /(?:opt|cpt|h-?1b)[^\n.]{0,80}will not be considered/,
    /\bu\.?s\.? citizens?(?:\/| and | or )(?:green cards?|permanent residents?)/,
    /\bus citizens?(?:\/| and | or )(?:green cards?|permanent residents?)/,
    /\bmust be (?:a |an )?(?:u\.?s\.? |us |united states )?citizens?\b/,
    /\b(?:u\.?s\.?|us|united states) citizens?\s+only\b/,
    /\bgreen cards?(?:\s+holders?)?\s+only\b/,
    /\bpermanent (?:work )?authori[sz]ation\b/,
    /\bunrestricted (?:work )?authori[sz]ation\b/,
];
const SPONSORSHIP_OFFER = [
    /visa sponsorship (?:is |will be )?(?:available|provided|offered)/,
    /sponsorship (?:is |will be )?(?:available|provided|offered)/,
    /\bwill sponsor\b/,
    /\b(?:we|employer) (?:will |can )?sponsor (?:h-?1b|visas?)\b/,
];

function sponsorshipExcerpt(text, pattern) {
    const match = String(text || '').match(new RegExp(pattern.source, 'i'));
    if (!match) return '';
    return match[0].replace(/\s+/g, ' ').trim().slice(0, 180);
}

function sponsorshipDetail(text) {
    const value = normalizeQuery(text);
    for (const pattern of SPONSORSHIP_REFUSAL) {
        if (pattern.test(value)) return { status: 'unavailable', excerpt: sponsorshipExcerpt(text, pattern) };
    }
    for (const pattern of SPONSORSHIP_OFFER) {
        if (pattern.test(value)) return { status: 'available', excerpt: sponsorshipExcerpt(text, pattern) };
    }
    return { status: 'unknown', excerpt: '' };
}

function detectSponsorship(text) {
    return sponsorshipDetail(text).status;
}

function detectEmployerKind(job) {
    const text = normalizeQuery(`${job.company || ''} ${job.title || ''} ${job.description || ''}`);
    if (/\bour client\b|\bstaffing agency\b|\brecruiting (?:agency|firm)\b|\bcontract[- ]to[- ]hire\b|\bcorp[- ]to[- ]corp\b|\bthrough (?:our|a) (?:partner|agency)\b/.test(text)) return 'staffing';
    if (job.company && !/^(confidential|stealth|undisclosed|hidden|private)$/i.test(String(job.company).trim())) return 'in_house';
    return 'unknown';
}

function detectRoleType(title) {
    const value = normalizeQuery(title);
    if (/\bbusiness intelligence\b|\bbi analyst\b|\bbi developer\b|\breporting analyst\b/.test(value)) return 'bi';
    if (/\bdata analyst\b|\banalytics analyst\b|\bproduct analyst\b/.test(value)) return 'data';
    if (/\bbusiness analyst\b|\bsystems analyst\b|\bfunctional analyst\b|\bprocess analyst\b/.test(value)) return 'ba';
    return 'other';
}

function jobLooksRemote(job) {
    return job.workplaceType === 'remote' || job.remote === true || /\bremote\b/i.test(`${job.location || ''} ${job.title || ''}`);
}

function summarizeDescription(description, max = 420) {
    const text = cleanText(description);
    if (!text) return '';
    if (text.length <= max) return text;
    const cut = text.slice(0, max);
    const trimmed = cut.replace(/\s+\S*$/, '');
    return `${trimmed || cut}…`;
}

function keyRequirements(description, limit = 6) {
    const parts = String(description || '')
        .split(/\r?\n|(?<=\.)\s+/)
        .map(line => cleanText(line))
        .filter(line => line.length > 20 && line.length < 240);
    const marked = parts.filter(line => /\b(must|required|requirements?|years|proficien|bachelor|master|sql|experience with|ability to)\b/i.test(line));
    return (marked.length ? marked : parts).slice(0, limit);
}

function scoreJob(preference, resumeText, job) {
    const roleTokens = tokens(preference.role);
    const titleTokens = tokens(job.title);
    const bodyTokens = tokens(`${job.title} ${job.description || ''}`);
    const resumeTokens = tokens(resumeText);
    const skillTokens = tokens(preference.skills);
    const roleTitle = intersectionRatio(roleTokens, titleTokens);
    const roleBody = intersectionRatio(roleTokens, bodyTokens);
    const resumeOverlap = resumeTokens.size ? intersectionRatio(resumeTokens, bodyTokens) : roleBody;
    const skillOverlap = skillTokens.size ? intersectionRatio(skillTokens, bodyTokens) : 0.6;
    const place = locationScore(preference, job);
    const wantedWorkplace = normalizeQuery(preference.remote_pref || preference.remotePref || 'any');
    const workplaceKnown = job.workplaceType && job.workplaceType !== 'unknown';
    const workStyle = wantedWorkplace === 'any' ? 1 : (!workplaceKnown ? 0.6 : (wantedWorkplace === job.workplaceType ? 1 : 0));
    const salaryMin = toInteger(preference.salary_min ?? preference.salaryMin);
    const salaryMax = toInteger(preference.salary_max ?? preference.salaryMax);
    const jobSalaryMin = job.salaryMin || job.salaryMax;
    const jobSalaryMax = job.salaryMax || job.salaryMin;
    let salaryFit = 1;
    if (salaryMin || salaryMax) {
        if (!jobSalaryMin && !jobSalaryMax) salaryFit = 0.6;
        else if (salaryMin && jobSalaryMax < salaryMin) salaryFit = 0;
        else if (salaryMax && jobSalaryMin > salaryMax) salaryFit = 0.85;
        else salaryFit = 1;
    }
    const rawUserExperience = preference.experience_years ?? preference.experienceYears;
    const userExperience = rawUserExperience === null || rawUserExperience === undefined || rawUserExperience === ''
        ? null
        : Number(rawUserExperience);
    const requiredExperience = detectMinimumExperience(job.description);
    const experienceFit = !Number.isFinite(userExperience) || requiredExperience === null
        ? 0.6
        : (userExperience >= requiredExperience ? 1 : Math.max(0, userExperience / requiredExperience));
    const userEducation = preference.education_level || preference.educationLevel || 'any';
    const requiredEducation = detectEducationRequirement(job.description);
    const educationFit = userEducation === 'any' || !requiredEducation
        ? (userEducation === 'any' ? 1 : 0.6)
        : (EDUCATION_RANK[userEducation] >= EDUCATION_RANK[requiredEducation] ? 1 : 0);
    const wantedEmployment = preference.employment_type || preference.employmentType || 'any';
    const actualEmployment = detectEmploymentType(job);
    const employmentFit = wantedEmployment === 'any' ? 1 : (!actualEmployment ? 0.6 : (actualEmployment === wantedEmployment ? 1 : 0));
    const sponsorshipPreference = preference.sponsorship || 'any';
    const sponsorship = sponsorshipDetail(job.description);
    const sponsorshipStatus = sponsorship.status;
    // Unknown is neutral. A refusal is a real penalty. An explicit offer is the full weight, plus a bonus below.
    const sponsorshipFit = sponsorshipPreference === 'required' && sponsorshipStatus === 'unavailable' ? 0 : 1;
    const ageDays = job.postedAt ? Math.max(0, (Date.now() - new Date(job.postedAt).getTime()) / 86400000) : 30;
    const freshness = Math.max(0, 1 - (ageDays / 90));
    const weighted = (roleTitle * 0.32) + (roleBody * 0.08) + (resumeOverlap * 0.08) + (skillOverlap * 0.06) +
        (place * 0.08) + (workStyle * 0.07) + (salaryFit * 0.06) + (experienceFit * 0.06) +
        (educationFit * 0.04) + (employmentFit * 0.03) + (sponsorshipFit * 0.08) + (freshness * 0.04);
    const reasons = [];
    if (roleTitle >= 0.66) reasons.push(`Strong title match for ${preference.role}`);
    else if (roleBody >= 0.5) reasons.push(`Relevant to ${preference.role}`);
    if (resumeText && resumeOverlap >= 0.08) reasons.push('Matches skills in your resume');
    if (skillTokens.size && skillOverlap >= 0.5) reasons.push('Key skills matched');
    if (wantedWorkplace !== 'any' && workplaceKnown && workStyle === 1) reasons.push(`${job.workplaceType[0].toUpperCase()}${job.workplaceType.slice(1)} preference matched`);
    if (preference.location && place >= 0.5) reasons.push('Location preference matched');
    if ((salaryMin || salaryMax) && salaryFit === 1) reasons.push('Salary range matched');
    if (requiredExperience !== null && Number.isFinite(userExperience) && userExperience >= requiredExperience) reasons.push(`Meets ${requiredExperience}+ years experience`);
    if (requiredEducation && educationFit === 1) reasons.push(`Education requirement matched`);
    if (wantedEmployment !== 'any' && employmentFit === 1) reasons.push('Employment type matched');
    if (sponsorshipPreference === 'required' && sponsorshipStatus === 'available') reasons.push('Visa sponsorship is offered');
    if (freshness >= 0.8) reasons.push('Recently posted');
    const preferenceMismatches = [];
    if (Math.max(roleTitle, roleBody) < 0.5) preferenceMismatches.push(`Only a partial match for ${preference.role}`);
    if (preference.location && place < 0.5) preferenceMismatches.push(`Outside ${preference.location}`);
    if (wantedWorkplace !== 'any' && workStyle !== 1) {
        preferenceMismatches.push(workplaceKnown
            ? `Work style is ${job.workplaceType}; you selected ${wantedWorkplace}`
            : 'Work style is not listed');
    }
    if (salaryMin || salaryMax) {
        if (!jobSalaryMin && !jobSalaryMax) preferenceMismatches.push('Salary is not listed');
        else if (salaryFit < 1) preferenceMismatches.push('Salary is outside your selected range');
    }
    if (Number.isFinite(userExperience)) {
        if (requiredExperience === null) preferenceMismatches.push('Experience requirement is not listed');
        else if (userExperience < requiredExperience) preferenceMismatches.push(`Requires ${requiredExperience}+ years; your profile has ${userExperience}`);
    }
    if (userEducation !== 'any') {
        if (!requiredEducation) preferenceMismatches.push('Education requirement is not listed');
        else if (educationFit !== 1) preferenceMismatches.push(`Requires ${requiredEducation.replace('_', ' ')}`);
    }
    if (wantedEmployment !== 'any') {
        if (!actualEmployment) preferenceMismatches.push('Employment type is not listed');
        else if (employmentFit !== 1) preferenceMismatches.push(`Employment type is ${actualEmployment.replace('_', ' ')}`);
    }
    if (sponsorshipPreference === 'required' && sponsorshipStatus === 'unavailable') {
        const quote = sponsorship.excerpt ? ` ("${sponsorship.excerpt}")` : '';
        preferenceMismatches.push(`Visa sponsorship is unavailable${quote}`);
    }
    if (skillTokens.size && skillOverlap < 0.5) preferenceMismatches.push('Fewer than half of your key skills are mentioned');
    let score = Math.round(weighted * 100);
    if (sponsorshipPreference === 'required' && sponsorshipStatus === 'available') score += 8;
    if (sponsorshipPreference === 'required' && sponsorshipStatus === 'unavailable') score = Math.min(score, 20);
    return {
        score: Math.max(0, Math.min(100, score)), reasons,
        roleRelevance: Math.max(roleTitle, roleBody), requiredExperience, requiredEducation,
        sponsorshipStatus, sponsorshipExcerpt: sponsorship.excerpt,
        isFullMatch: preferenceMismatches.length === 0, preferenceMismatches,
    };
}

function rankJobs(preferences, resumeText, jobs, limit = 50) {
    const bestByCanonical = new Map();
    for (const job of jobs) {
        for (const preference of preferences) {
            const wantedLocation = normalizeQuery(preference.location);
            const cityMiss = wantedLocation && !['any', 'anywhere'].includes(wantedLocation) && locationScore(preference, job) < 0.5;
            if (cityMiss && !jobLooksRemote(job)) continue;
            const result = scoreJob(preference, resumeText, job);
            if (result.roleRelevance < 0.25) continue;
            const key = job.canonicalKey || canonicalizeUrl(job.applyUrl) || stableHash(`${job.company}|${job.title}|${job.location}`);
            const existing = bestByCanonical.get(key);
            const candidate = {
                ...job, matchScore: result.score, matchReasons: result.reasons, matchedRole: preference.role,
                matchCategory: result.isFullMatch ? 'full' : 'recommended',
                preferenceMismatches: result.preferenceMismatches,
                matchDetails: {
                    requiredExperience: result.requiredExperience, requiredEducation: result.requiredEducation,
                    sponsorshipStatus: result.sponsorshipStatus, sponsorshipExcerpt: result.sponsorshipExcerpt,
                },
            };
            if (!existing || (candidate.matchCategory === 'full' && existing.matchCategory !== 'full') ||
                (candidate.matchCategory === existing.matchCategory && candidate.matchScore > existing.matchScore)) {
                bestByCanonical.set(key, candidate);
            }
        }
    }
    return [...bestByCanonical.values()]
        .sort((a, b) => (a.matchCategory === b.matchCategory ? 0 : a.matchCategory === 'full' ? -1 : 1) ||
            b.matchScore - a.matchScore || new Date(b.postedAt || 0) - new Date(a.postedAt || 0))
        .slice(0, limit);
}

module.exports = {
    SHORT_TOKENS, canonicalizeUrl, cleanText, detectEducationRequirement, detectEmployerKind,
    detectEmploymentType, detectMinimumExperience, detectRoleType, detectSponsorship, httpsUrl,
    jobLooksRemote, keyRequirements, normalizeJob, normalizeQuery, parseAnnualSalary, rankJobs,
    scoreJob, sponsorshipDetail, summarizeDescription, tokens,
};
