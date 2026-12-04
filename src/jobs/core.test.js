'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const {
    canonicalizeUrl, detectEducationRequirement, detectEmploymentType,
    detectMinimumExperience, detectSponsorship, normalizeJob, rankJobs, scoreJob,
} = require('./core');

test('normalizeJob rejects incomplete postings and cleans HTML', () => {
    assert.equal(normalizeJob({ title: 'Engineer' }), null);
    const job = normalizeJob({ source: 'Greenhouse', id: 42, title: ' Data Engineer ', company: 'Acme', location: 'Remote', description: '<p>Build &amp; ship</p>', applyUrl: 'https://example.com/job/42?utm_source=x' });
    assert.equal(job.id, 'greenhouse:42');
    assert.equal(job.description, 'Build & ship');
    assert.equal(job.workplaceType, 'remote');
});
test('canonicalizeUrl removes tracking parameters', () => {
    assert.equal(canonicalizeUrl('https://EXAMPLE.com/jobs/1/?utm_source=test&x=2#top'), 'https://example.com/jobs/1?x=2');
});

test('ranking favors the requested title and returns explanations', () => {
    const preference = { role: 'Solutions Engineer', location: 'Chicago', remote_pref: 'hybrid' };
    const exact = normalizeJob({ source: 'lever', id: '1', title: 'Senior Solutions Engineer', company: 'Acme', location: 'Chicago, IL', workplaceType: 'hybrid', description: 'Customer solutions, APIs and cloud integrations', applyUrl: 'https://jobs.example/1', postedAt: new Date().toISOString() });
    const unrelated = normalizeJob({ source: 'lever', id: '2', title: 'Payroll Specialist', company: 'Acme', location: 'Chicago, IL', workplaceType: 'hybrid', description: 'Payroll operations', applyUrl: 'https://jobs.example/2' });
    const ranked = rankJobs([preference], 'APIs cloud customer architecture', [unrelated, exact]);
    assert.equal(ranked.length, 1);
    assert.equal(ranked[0].id, exact.id);
    assert.ok(ranked[0].matchReasons.length >= 2);
    assert.equal(ranked[0].matchCategory, 'full');
});

test('selected locations exclude otherwise relevant jobs in other cities', () => {
    const preferences = [
        { role: 'Solutions Engineer', location: 'Chicago, IL', remote_pref: 'any' },
        { role: 'Solutions Engineer', location: 'Austin', remote_pref: 'any' },
    ];
    const chicago = normalizeJob({ source: 'lever', id: 'chi', title: 'Solutions Engineer', location: 'Chicago, IL', applyUrl: 'https://example.com/chi' });
    const paris = normalizeJob({ source: 'lever', id: 'paris', title: 'Solutions Engineer', location: 'Paris, France', applyUrl: 'https://example.com/paris' });
    const ranked = rankJobs(preferences, '', [paris, chicago]);
    assert.deepEqual(ranked.map(job => job.id), [chicago.id]);
});

test('missing salary data is neutral rather than a false perfect match', () => {
    const job = normalizeJob({ source: 'ashby', id: '1', title: 'Data Scientist', applyUrl: 'https://example.com/1', location: 'Remote', remote: true });
    const result = scoreJob({ role: 'Data Scientist', salary_min: 200000, remote_pref: 'remote' }, '', job);
    assert.ok(result.score < 100);
    assert.ok(result.score > 50);
});

test('extracts structured expectations from job descriptions and metadata', () => {
    assert.equal(detectMinimumExperience('Requires 4+ years of customer-facing experience.'), 4);
    assert.equal(detectEducationRequirement("Bachelor's degree or equivalent experience"), 'bachelor');
    assert.equal(detectSponsorship('Candidates must be authorized without sponsorship.'), 'unavailable');
    assert.equal(detectEmploymentType({ title: 'Engineer', metadata: { employmentType: 'FullTime' } }), 'full_time');
});

test('experience, education, employment type, and sponsorship affect ranking', () => {
    const preference = {
        role: 'Solutions Engineer', location: 'Chicago', remote_pref: 'hybrid', salary_min: 100000,
        experience_years: 4, education_level: 'bachelor', employment_type: 'full_time', sponsorship: 'required',
    };
    const matching = normalizeJob({
        source: 'ashby', id: 'match', title: 'Solutions Engineer', company: 'Acme', location: 'Chicago',
        workplaceType: 'hybrid', salaryMax: 150000, postedAt: new Date().toISOString(),
        description: "3+ years experience. Bachelor's degree. Visa sponsorship is available.",
        metadata: { employmentType: 'FullTime' }, applyUrl: 'https://example.com/match',
    });
    const mismatch = normalizeJob({
        source: 'ashby', id: 'mismatch', title: 'Solutions Engineer', company: 'Other', location: 'Chicago',
        workplaceType: 'hybrid', salaryMax: 150000, postedAt: new Date().toISOString(),
        description: '10+ years experience. Doctorate required. We are unable to sponsor visas.',
        metadata: { employmentType: 'Contract' }, applyUrl: 'https://example.com/mismatch',
    });
    const ranked = rankJobs([preference], '', [mismatch, matching]);
    assert.equal(ranked[0].id, matching.id);
    assert.ok(ranked[0].matchScore > ranked[1].matchScore);
    assert.ok(ranked[0].matchReasons.includes('Employment type matched'));
    assert.equal(ranked[0].matchCategory, 'full');
    assert.equal(ranked[1].matchCategory, 'recommended');
    assert.ok(ranked[1].preferenceMismatches.some(item => item.startsWith('Visa sponsorship is unavailable')));
});

test('unverified requested criteria are shown as recommended alternatives', () => {
    const job = normalizeJob({ source: 'lever', id: 'unknowns', title: 'Solutions Engineer', location: 'Chicago', applyUrl: 'https://example.com/unknowns' });
    const [ranked] = rankJobs([{
        role: 'Solutions Engineer', location: 'Chicago', remote_pref: 'any', salary_min: 100000,
        experience_years: 3, education_level: 'bachelor', employment_type: 'full_time', sponsorship: 'required',
    }], '', [job]);
    assert.equal(ranked.matchCategory, 'recommended');
    assert.ok(ranked.preferenceMismatches.includes('Salary is not listed'));
    assert.ok(ranked.preferenceMismatches.includes('Experience requirement is not listed'));
    assert.ok(ranked.preferenceMismatches.includes('Education requirement is not listed'));
    assert.ok(ranked.preferenceMismatches.includes('Employment type is not listed'));
    assert.equal(ranked.preferenceMismatches.some(item => /not confirmed/i.test(item)), false);
});

test('remote roles stay in the list when a city is saved', () => {
    const preference = { role: 'Business Analyst', location: 'Chicago, IL', remote_pref: 'remote' };
    const remote = normalizeJob({ source: 'greenhouse', id: 'remote', title: 'Business Intelligence Analyst', location: 'Remote - United States', workplaceType: 'remote', applyUrl: 'https://example.com/remote' });
    const paris = normalizeJob({ source: 'greenhouse', id: 'paris', title: 'Business Analyst', location: 'Paris, France', applyUrl: 'https://example.com/paris' });
    const ranked = rankJobs([preference], '', [paris, remote]);
    assert.deepEqual(ranked.map(job => job.id), [remote.id]);
});

test('short role tokens such as BI are kept', () => {
    const { tokens } = require('./core');
    assert.ok(tokens('BI Analyst').has('bi'));
    assert.ok(tokens('QA').has('qa'));
    assert.ok(tokens('ML Engineer').has('ml'));
    assert.ok(tokens('AI').has('ai'));
    assert.ok(tokens('R').has('r'));
    assert.ok(tokens('BA').has('ba'));
    assert.equal(tokens('to be').has('to'), false);
});

test('sponsorship refusals cap the score and offers rank above unknown', () => {
    const preference = { role: 'Business Analyst', location: 'Chicago', remote_pref: 'any', sponsorship: 'required' };
    const base = { source: 'greenhouse', title: 'Business Analyst', location: 'Chicago, IL', workplaceType: 'onsite', applyUrl: 'https://example.com/job' };
    const offered = normalizeJob({ ...base, id: 'yes', description: 'Visa sponsorship is available.' });
    const unknown = normalizeJob({ ...base, id: 'unk', description: 'SQL and dashboards.', applyUrl: 'https://example.com/unk' });
    const refused = normalizeJob({ ...base, id: 'no', description: 'We do not offer visa sponsorship.', applyUrl: 'https://example.com/no' });
    const ranked = rankJobs([preference], '', [refused, unknown, offered]);
    assert.equal(ranked[0].id, offered.id);
    assert.ok(ranked.find(job => job.id === refused.id).matchScore <= 20);
    assert.ok(ranked.find(job => job.id === offered.id).matchScore > ranked.find(job => job.id === unknown.id).matchScore);
    assert.match(ranked.find(job => job.id === refused.id).preferenceMismatches.join(' '), /do not offer visa sponsorship/i);
    assert.equal(detectSponsorship('Must be a U.S. citizen or green card holder.'), 'unavailable');
    assert.equal(detectSponsorship('No C2C/H-1B.'), 'unavailable');
    assert.equal(detectSponsorship('Candidates must be authorized to work without sponsorship.'), 'unavailable');
    assert.equal(detectSponsorship('Sponsorship will be provided.'), 'available');
    assert.equal(detectSponsorship('SQL and stakeholder management.'), 'unknown');
});

test('masters without the word degree is still a master requirement', () => {
    assert.equal(detectEducationRequirement('Masters preferred'), 'master');
});

test('experience ignores a benefits mention and uses the real requirement', () => {
    assert.equal(detectMinimumExperience('401k after 2 years. Requires 5+ years of analytics experience.'), 5);
});
