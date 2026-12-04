'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { appendSkills, missingSkills, skillsToAdd } = require('./skillsAppend');

const ORIGINAL = [
    'Jordan Rivera',
    'jordan@example.com',
    '',
    'SUMMARY',
    'Data analyst who builds dashboards.',
    '',
    'SKILLS',
    'Python, SQL, Power BI',
    '',
    'EXPERIENCE',
    'Data Analyst — Acme Corp',
    '- Built dashboards for 40 managers',
    '',
    'EDUCATION',
    'B.S. Statistics, State University',
    '',
].join('\n');

const JOB = [
    'Data Analyst',
    'Requirements:',
    '- SQL and Python',
    '- Power BI dashboards',
    '- Tableau experience',
    '- dbt models for the warehouse',
    'We publish weekly reporting for operations.',
].join('\n');

test('only the skills section changes and existing skills keep their text and order', () => {
    const { text, added, createdSection } = appendSkills(ORIGINAL, ['Tableau', 'dbt']);
    assert.equal(createdSection, false);
    assert.deepEqual(added, ['Tableau', 'dbt']);
    const skillsAt = ORIGINAL.indexOf('SKILLS\n');
    const experienceAt = ORIGINAL.indexOf('\nEXPERIENCE');
    assert.equal(text.slice(0, skillsAt), ORIGINAL.slice(0, skillsAt));
    assert.equal(text.slice(text.indexOf('\nEXPERIENCE')), ORIGINAL.slice(experienceAt));
    assert.match(text, /Python, SQL, Power BI, Tableau, dbt/);
    assert.ok(text.includes('Python, SQL, Power BI'), 'existing skill text is still there, in order');
    assert.equal(text.split('\nEXPERIENCE')[1], ORIGINAL.split('\nEXPERIENCE')[1]);
    assert.equal(text.split('SKILLS\n')[0], ORIGINAL.split('SKILLS\n')[0]);
});

test('aliases and case do not create a second copy of a skill', () => {
    const { text, added } = appendSkills(ORIGINAL, ['power bi', 'PowerBI', 'sql', 'PYTHON']);
    assert.deepEqual(added, []);
    assert.equal(text, ORIGINAL);
    const found = missingSkills({ resumeText: ORIGINAL, jobText: JOB });
    assert.ok(!found.missing.some(skill => skill.toLowerCase().replace(/[^a-z0-9]/g, '') === 'powerbi'));
    assert.ok(!found.missing.some(skill => skill.toLowerCase() === 'sql'));
    assert.ok(found.missing.some(skill => skill.toLowerCase() === 'tableau'));
});

test('unticked skills are not added', () => {
    const found = missingSkills({ resumeText: ORIGINAL, jobText: JOB });
    const ticked = skillsToAdd(found.missing, [found.missing.find(skill => /tableau/i.test(skill))]);
    assert.deepEqual(ticked.map(skill => skill.toLowerCase()), ['tableau']);
    const { text, added } = appendSkills(ORIGINAL, ticked);
    assert.deepEqual(added.map(skill => skill.toLowerCase()), ['tableau']);
    assert.ok(!/dbt/i.test(text.slice(text.indexOf('SKILLS'), text.indexOf('EXPERIENCE'))));
    assert.ok(!skillsToAdd(found.missing, ['Invented leadership of 40 people']).length);
});

test('a resume with no skills section gains a Skills heading and nothing before it changes', () => {
    const bare = 'Jordan Rivera\n\nEXPERIENCE\nData Analyst — Acme Corp\n- Built dashboards\n';
    const { text, added, createdSection } = appendSkills(bare, ['Tableau', 'dbt']);
    assert.equal(createdSection, true);
    assert.deepEqual(added, ['Tableau', 'dbt']);
    assert.ok(text.startsWith(bare), 'every earlier character stays');
    assert.match(text, /\nSkills\nTableau, dbt\n$/);
    assert.equal(text.slice(0, bare.length), bare);
});

test('a labeled skills line does not gain a skill it already names', () => {
    const labeled = 'SKILLS\nLanguages: Python, SQL\nTools: Excel\n\nEXPERIENCE\nAnalyst\n';
    const { text, added } = appendSkills(labeled, ['Python', 'Tableau']);
    assert.deepEqual(added, ['Tableau']);
    assert.match(text, /Languages: Python, SQL/);
    assert.match(text, /Tools: Excel, Tableau/);
    assert.equal(text.split('\nEXPERIENCE')[1], labeled.split('\nEXPERIENCE')[1]);
});

test('bullet and semicolon skills sections keep their separator', () => {
    const bullets = 'SKILLS\n- Python\n- SQL\n\nEXPERIENCE\nAnalyst\n';
    const bulleted = appendSkills(bullets, ['Tableau']);
    assert.equal(bulleted.text.split('\nEXPERIENCE')[0], 'SKILLS\n- Python\n- SQL\n- Tableau\n');
    const semis = 'SKILLS\nPython; SQL\n\nEXPERIENCE\nAnalyst\n';
    assert.match(appendSkills(semis, ['Tableau']).text, /Python; SQL; Tableau/);
});
