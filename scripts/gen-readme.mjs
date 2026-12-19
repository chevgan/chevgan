#!/usr/bin/env node
// Rewrites the generated parts of README.md:
//   - "Open source contributions": my PRs and issues in repos I don't own (GitHub search)
//   - "Projects": my featured repos with live stars and npm or PyPI downloads
// Usage: [GITHUB_TOKEN=...] node scripts/gen-readme.mjs [README.md]

import { readFileSync, writeFileSync } from 'node:fs';

const LOGIN = 'chevgan';
// owners whose repos don't count as outside open source work
const SKIP_OWNERS = [LOGIN];
const MAX_ROWS = 15;
// featured projects, in display order
const PROJECTS = [
  { repo: 'watchreel', pypi: 'watchreel', emoji: '🎬',
    about: 'local video analysis for AI agents: a YouTube, TikTok or Instagram link or a file in, transcript, on-screen text (OCR) and key frames out' },
  { repo: 'whydone', npm: 'whydone', emoji: '📓',
    about: 'a decision log your AI coding agent writes and reads back: `/log` after a task, `/recall` before the next' },
  { repo: 'react-ai-voice-visualizer', npm: 'react-ai-voice-visualizer', emoji: '🎙',
    about: 'React components for AI voice interfaces with real-time audio visualization' },
];
const FILE = process.argv[2] ?? 'README.md';

// public search works without a token too, just with a lower rate limit
const TOKEN = process.env.GITHUB_TOKEN;
const HEADERS = { Accept: 'application/vnd.github+json', ...(TOKEN && { Authorization: `Bearer ${TOKEN}` }) };

async function gh(path) {
  const res = await fetch(`https://api.github.com/${path}`, { headers: HEADERS });
  if (!res.ok) throw new Error(`${path}: ${res.status} ${await res.text()}`);
  return res.json();
}

const fmt = n => n >= 1000 ? (n / 1000).toFixed(1).replace(/\.0$/, '') + 'k' : String(n);
const cell = s => String(s ?? '').replaceAll('|', '\\|').replaceAll('\n', ' ').trim();

// "fix(tools): show x" -> "Show x"
const title = t => {
  const raw = String(t ?? '').trim();
  const s = raw.replace(/^(feat|fix|docs|chore|refactor|perf|test|build|ci|style|revert)(\([^)]*\))?!?:\s*/i, '');
  return s === raw ? raw : s.charAt(0).toUpperCase() + s.slice(1);
};

// ---------- open source contributions ----------

async function searchMine(kind) {
  const skip = SKIP_OWNERS.map(o => `-user:${o}`).join(' ');
  const q = encodeURIComponent(`author:${LOGIN} is:${kind} ${skip}`);
  const items = [];
  for (let page = 1; page <= 3; page++) {
    const json = await gh(`search/issues?q=${q}&sort=created&order=desc&per_page=100&page=${page}`);
    items.push(...json.items);
    if (json.items.length < 100) break;
  }
  return items;
}

function contributionRow(item) {
  const repo = item.repository_url.replace('https://api.github.com/repos/', '');
  const pr = item.pull_request;
  let status, rank, when;
  if (pr?.merged_at) { status = '✅ merged'; rank = 0; when = pr.merged_at; }
  else if (pr && item.state === 'open') { status = item.draft ? '📝 draft' : '👀 in review'; rank = 1; when = item.created_at; }
  else if (pr) return null; // closed without merge
  else if (item.state === 'open') { status = '🐛 reported'; rank = 2; when = item.created_at; }
  else if (item.state_reason === 'completed') { status = '🐛 fixed'; rank = 2; when = item.closed_at; }
  else return null; // closed as not planned / duplicate
  const what = `${pr ? '' : 'Bug report: '}${cell(title(item.title))} ([#${item.number}](${item.html_url}))`;
  return {
    rank, when, merged: !!pr?.merged_at, repo,
    md: `| [${cell(repo.split('/')[1])}](https://github.com/${repo}) | ${what} | ${status} |`,
  };
}

async function contributionsBlock() {
  const [prs, issues] = await Promise.all([searchMine('pr'), searchMine('issue')]);
  const rows = [...prs, ...issues].map(contributionRow).filter(Boolean)
    .sort((a, b) => a.rank - b.rank || b.when.localeCompare(a.when));
  const merged = rows.filter(r => r.merged);
  const projects = new Set(merged.map(r => r.repo)).size;
  const summary = merged.length
    ? `**${merged.length} merged pull request${merged.length === 1 ? '' : 's'}** in ${projects} project${projects === 1 ? '' : 's'}.`
    : 'Fixes and features I sent to other projects.';
  return [
    summary,
    '',
    '| Project | What I did | Status |',
    '|---|---|---|',
    ...rows.slice(0, MAX_ROWS).map(r => r.md),
    '',
    `[All my pull requests →](https://github.com/search?q=author%3A${LOGIN}+type%3Apr+-user%3A${LOGIN}&type=pullrequests)`,
  ].join('\n');
}

// ---------- projects ----------

// npm all-time downloads: the API caps one range at ~18 months, so sum ranges
// from the package's creation date.
async function npmTotal(pkg) {
  try {
    const meta = await fetch(`https://registry.npmjs.org/${pkg}`).then(r => (r.ok ? r.json() : null));
    const created = meta?.time?.created;
    if (!created) return null;
    const iso = d => d.toISOString().slice(0, 10);
    const DAY = 86_400_000;
    let total = 0;
    for (let start = new Date(created), today = new Date(); start <= today;) {
      const end = new Date(Math.min(start.getTime() + 540 * DAY, today.getTime()));
      const r = await fetch(`https://api.npmjs.org/downloads/point/${iso(start)}:${iso(end)}/${pkg}`);
      if (r.ok) total += (await r.json()).downloads ?? 0;
      start = new Date(end.getTime() + DAY);
    }
    return total;
  } catch { return null; }
}

// PyPI all-time downloads from pepy.tech: every download in PyPI's public logs, mirrors included.
// Same kind of number as the npm total above, which is not filtered either. For real usage look at
// pypistats.org "without mirrors", not at this.
async function pypiTotal(pkg) {
  try {
    const r = await fetch(`https://pepy.tech/api/v2/projects/${pkg}`);
    const n = r.ok ? (await r.json()).total_downloads : null;
    return Number.isFinite(n) ? n : null;
  } catch { return null; }
}

async function projectsBlock() {
  const found = await gh(`search/repositories?q=${encodeURIComponent(`user:${LOGIN} fork:true`)}&per_page=100`);
  const stars = Object.fromEntries(found.items.map(r => [r.name, r.stargazers_count]));
  const lines = await Promise.all(PROJECTS.map(async p => {
    const dl = p.npm ? await npmTotal(p.npm) : p.pypi ? await pypiTotal(p.pypi) : null;
    const stats = [
      stars[p.repo] ? `★ ${fmt(stars[p.repo])}` : null,
      dl ? `${fmt(dl)} ${p.npm ? 'npm' : 'PyPI'} downloads` : null,
    ].filter(Boolean).join(' · ');
    return `- ${p.emoji} **[${p.repo}](https://github.com/${LOGIN}/${p.repo})**: ${p.about}${stats ? ` <sub>${stats}</sub>` : ''}`;
  }));
  return lines.join('\n');
}

// ---------- write ----------

function replaceBlock(text, name, body) {
  const start = `<!-- ${name}:START -->`, end = `<!-- ${name}:END -->`;
  const s = text.indexOf(start), e = text.indexOf(end);
  if (s < 0 || e < s) throw new Error(`markers ${name} not found in ${FILE}`);
  return text.slice(0, s) + start + '\n' + body + '\n' + text.slice(e);
}

const readme = readFileSync(FILE, 'utf8');
let next = readme;
next = replaceBlock(next, 'OSS-CONTRIBUTIONS', await contributionsBlock());
next = replaceBlock(next, 'PROJECTS', await projectsBlock());

if (next === readme) console.log('no changes');
else { writeFileSync(FILE, next); console.log(`updated ${FILE}`); }
