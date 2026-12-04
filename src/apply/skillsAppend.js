'use strict';

// Add-skills apply mode. The only edit is appending job skills the Skills section does not already
// list. Existing skills keep their text, case and order. No other section is rewritten.
//
// A resume with no Skills section gets one new "Skills" heading at the end (the heading
// src/careerops/parse.js already recognises). Every character before that heading stays as it was.

const { headingType } = require('../careerops/parse');
const { extractKeywords } = require('../careerops/keywords');

function skillKey(value) {
    return String(value || '').toLowerCase().replace(/[^a-z0-9+#]/g, '');
}

function newlineOf(text) {
    return text.includes('\r\n') ? '\r\n' : '\n';
}

function linesOf(text) {
    return String(text || '').split(/\r?\n/);
}

/** Locate the first skills section. `end` is the index of the next heading, or lines.length. */
function findSkillsSection(text) {
    const lines = linesOf(text);
    let known = false;
    let start = -1;
    let previous = '';
    for (let i = 0; i < lines.length; i += 1) {
        const raw = lines[i];
        const trimmed = raw.trim();
        const afterWrapped = previous.length >= 70 && !/[.!?:]$/.test(previous.trim());
        const type = headingType(raw, { known, afterWrapped });
        if (trimmed) previous = trimmed;
        if (!type) continue;
        known = true;
        if (type === 'skills' && start === -1) start = i;
        else if (start !== -1) return { lines, start, end: i };
    }
    if (start !== -1) return { lines, start, end: lines.length };
    return { lines, start: -1, end: lines.length };
}

function bodyLines(section) {
    if (section.start === -1) return [];
    return section.lines.slice(section.start + 1, section.end);
}

function detectFormat(body) {
    const content = body.map(line => line.trim()).filter(Boolean);
    if (!content.length) return { kind: 'inline', sep: ',' };
    const bulletRe = /^\s*([-*•·▪])\s*/;
    const bullets = content.filter(line => bulletRe.test(line));
    if (bullets.length >= Math.ceil(content.length / 2)) {
        const mark = (bullets[0].match(bulletRe) || [])[1] || '-';
        return { kind: 'bullet', mark };
    }
    const counts = { ',': 0, ';': 0, '|': 0 };
    for (const line of content) {
        counts[','] += (line.split(',').length - 1);
        counts[';'] += (line.split(';').length - 1);
        counts['|'] += (line.split('|').length - 1);
    }
    const best = Object.entries(counts).sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))[0];
    if (best[1] > 0) return { kind: 'inline', sep: best[0] };
    if (content.length > 1) return { kind: 'lines' };
    return { kind: 'inline', sep: ',' };
}

function splitSkills(body, format) {
    const found = [];
    for (const raw of body) {
        const line = raw.trim();
        if (!line) continue;
        if (format.kind === 'bullet') {
            const value = line.replace(/^\s*[-*•·▪]\s*/, '').trim();
            if (value) found.push(value);
            continue;
        }
        if (format.kind === 'lines') {
            found.push(line);
            continue;
        }
        const sep = format.sep === '|' ? '\\|' : format.sep;
        const unlabeled = line.replace(/^[A-Za-z][A-Za-z0-9 &/+-]{0,32}:\s*/, '');
        for (const part of unlabeled.split(new RegExp(`\\s*${sep}\\s*`))) {
            const value = part.trim();
            if (value) found.push(value);
        }
    }
    return found;
}

function displayTerm(term, jobText) {
    const needle = String(term || '').trim();
    if (!needle) return '';
    const pattern = new RegExp(`(?<![A-Za-z0-9+#])${needle.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}(?![A-Za-z0-9+#])`, 'i');
    const found = String(jobText || '').match(pattern);
    return found ? found[0] : needle;
}

function missingSkills({ resumeText, jobText }) {
    const section = findSkillsSection(resumeText);
    const format = detectFormat(bodyLines(section));
    const existing = section.start === -1 ? [] : splitSkills(bodyLines(section), format);
    const have = new Set(existing.map(skillKey).filter(Boolean));
    const missing = [];
    for (const { term } of extractKeywords(jobText, { limit: 16 })) {
        const key = skillKey(term);
        if (!key || have.has(key) || missing.some(item => skillKey(item) === key)) continue;
        missing.push(displayTerm(term, jobText));
        have.add(key);
    }
    return { missing, hasSkillsSection: section.start !== -1 };
}

/** Keep only ticked skills that this job is actually missing. Client wording cannot add anything else. */
function skillsToAdd(missing, ticked) {
    const allowed = new Map((missing || []).map(skill => [skillKey(skill), skill]));
    const added = [];
    const seen = new Set();
    for (const raw of Array.isArray(ticked) ? ticked : []) {
        const key = skillKey(raw);
        if (!key || !allowed.has(key) || seen.has(key)) continue;
        seen.add(key);
        added.push(allowed.get(key));
    }
    return added;
}

function glueFor(sep) {
    if (sep === '|') return ' | ';
    return `${sep} `;
}

/**
 * Append `skills` to the skills section. Skills already listed (case-insensitive, ignoring
 * spaces and punctuation, so "Power BI" and "PowerBI" match) are not added again.
 * @returns {{ text: string, added: string[], createdSection: boolean }}
 */
function appendSkills(resumeText, skills) {
    const original = String(resumeText || '');
    const section = findSkillsSection(original);
    const format = detectFormat(bodyLines(section));
    const existing = section.start === -1 ? [] : splitSkills(bodyLines(section), format);
    const have = new Set(existing.map(skillKey).filter(Boolean));
    const added = [];
    for (const raw of Array.isArray(skills) ? skills : []) {
        const label = String(raw || '').trim();
        const key = skillKey(label);
        if (!label || !key || have.has(key)) continue;
        have.add(key);
        added.push(label);
    }
    if (!added.length) return { text: original, added, createdSection: false };
    const newline = newlineOf(original);
    if (section.start === -1) {
        const gap = original.endsWith('\n') || original.endsWith('\r') ? newline : `${newline}${newline}`;
        const text = `${original}${gap}Skills${newline}${added.join(', ')}${newline}`;
        return { text, added, createdSection: true };
    }
    const lines = section.lines.slice();
    let insertAt = section.end;
    while (insertAt > section.start + 1 && !lines[insertAt - 1].trim()) insertAt -= 1;
    if (format.kind === 'bullet') {
        const insert = added.map(skill => `${format.mark} ${skill}`);
        lines.splice(insertAt, 0, ...insert);
    } else if (format.kind === 'lines') {
        lines.splice(insertAt, 0, ...added);
    } else {
        let last = -1;
        for (let i = section.start + 1; i < section.end; i += 1) if (lines[i].trim()) last = i;
        const glue = glueFor(format.sep);
        if (last === -1) lines.splice(section.start + 1, 0, added.join(glue));
        else {
            const current = lines[last];
            const joiner = current.trim().endsWith(format.sep) ? ' ' : glue;
            lines[last] = `${current}${joiner}${added.join(glue)}`;
        }
    }
    return { text: lines.join(newline), added, createdSection: false };
}

module.exports = {
    appendSkills, findSkillsSection, missingSkills, skillKey, skillsToAdd,
};
