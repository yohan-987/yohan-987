#!/usr/bin/env node
// Generates the animated, dark-mode aquarium SVGs used by the profile README.
//
//   node .github/scripts/aquarium.mjs --user <login>     real data (needs GH_TOKEN or GITHUB_TOKEN)
//   node .github/scripts/aquarium.mjs --demo             placeholder data, no network
//   options: --out <dir> --name <display name> --readme <README.md to cache-bust>
//
// Output: assets/aquarium/{aquarium,profile,stats}.svg
// Animation is pure SVG (CSS keyframes + SMIL), which GitHub renders inside <img>.
// No scripts, no external requests: everything is inlined.

import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import { parseArgs } from 'node:util';

const { values: args } = parseArgs({
  options: {
    user: { type: 'string' },
    out: { type: 'string', default: 'assets/aquarium' },
    name: { type: 'string' }, // display name for the profile card (defaults to the GitHub name)
    readme: { type: 'string' }, // README to stamp image URLs with a content hash (cache busting)
    demo: { type: 'boolean', default: false },
  },
});
const reEsc = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

/* ------------------------------------------------------------------ helpers */

const esc = (s) =>
  String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const clamp = (v, a, b) => Math.min(b, Math.max(a, v));
const f = (n) => Math.round(n * 10) / 10;
const frac = (n) => n - Math.floor(n);
const trunc = (s, n) => (s.length > n ? s.slice(0, n - 1) + '…' : s);

function hash(str) {
  let h = 2166136261 >>> 0;
  for (const ch of String(str)) {
    h ^= ch.charCodeAt(0);
    h = Math.imul(h, 16777619) >>> 0;
  }
  return h;
}
// Seeded PRNG so the output only changes when the data does (clean commits).
function rng(seed) {
  let a = seed >>> 0;
  return () => {
    a |= 0;
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}
const hex2rgb = (h) => {
  h = h.replace('#', '');
  if (h.length === 3) h = [...h].map((c) => c + c).join('');
  const n = parseInt(h, 16);
  return [(n >> 16) & 255, (n >> 8) & 255, n & 255];
};
const mix = (a, b, t) => {
  const A = hex2rgb(a), B = hex2rgb(b);
  return '#' + A.map((v, i) => Math.round(v * (1 - t) + B[i] * t).toString(16).padStart(2, '0')).join('');
};
const fmt = (n) =>
  n >= 1e6 ? (n / 1e6).toFixed(1).replace(/\.0$/, '') + 'M'
  : n >= 1e3 ? (n / 1e3).toFixed(n >= 1e4 ? 0 : 1).replace(/\.0$/, '') + 'K'
  : String(n);

function wrap(text, max, maxLines) {
  const words = (text || '').split(/\s+/).filter(Boolean);
  const lines = [];
  let cur = '';
  for (const w of words) {
    const next = (cur + ' ' + w).trim();
    if (next.length <= max) cur = next;
    else { if (cur) lines.push(cur); cur = w; }
  }
  if (cur) lines.push(cur);
  const cut = lines.length > maxLines;
  lines.length = Math.min(lines.length, maxLines);
  return lines.map((l, i) => (i === maxLines - 1 && cut ? trunc(l, max - 1).replace(/[\s,.;:]+…?$/, '') + '…' : trunc(l, max)));
}

const ABBR = {
  TypeScript: 'TS', JavaScript: 'JS', Python: 'PY', Vue: 'V', 'C++': 'C+', C: 'C', 'C#': 'C#', Java: 'JV',
  Go: 'GO', Rust: 'RS', HTML: '<>', CSS: '#', SCSS: 'SC', Shell: 'SH', Markdown: 'MD', 'Jupyter Notebook': 'NB',
  Dart: 'DT', Kotlin: 'KT', Swift: 'SW', PHP: 'PH', Ruby: 'RB', Lua: 'LU', Dockerfile: 'DK',
};
const abbr = (n) => ABBR[n] || n.slice(0, 2).toUpperCase();

/* ------------------------------------------------------------------- data */

const QUERY = `
query($login: String!) {
  user(login: $login) {
    login name bio location company avatarUrl
    followers { totalCount }
    pinnedItems(first: 6, types: [REPOSITORY]) {
      nodes { ... on Repository { name description stargazerCount forkCount primaryLanguage { name color } } }
    }
    repositories(ownerAffiliations: OWNER, isFork: false, privacy: PUBLIC, first: 100,
                 orderBy: { field: STARGAZERS, direction: DESC }) {
      totalCount
      nodes { name description stargazerCount forkCount isArchived primaryLanguage { name color } }
    }
    contributionsCollection {
      contributionCalendar { weeks { contributionDays { date contributionCount } } }
    }
  }
}`;

const toRepo = (r) => ({
  name: r.name,
  description: r.description || '',
  stars: r.stargazerCount,
  forks: r.forkCount,
  lang: r.primaryLanguage?.name || null,
  color: r.primaryLanguage?.color || null,
});

async function loadProfile(login) {
  const token = process.env.GH_TOKEN || process.env.GITHUB_TOKEN;
  if (!token) throw new Error('Set GH_TOKEN or GITHUB_TOKEN (or run with --demo).');
  const res = await fetch('https://api.github.com/graphql', {
    method: 'POST',
    headers: { Authorization: `bearer ${token}`, 'Content-Type': 'application/json', 'User-Agent': 'aquarium-readme' },
    body: JSON.stringify({ query: QUERY, variables: { login } }),
  });
  if (!res.ok) throw new Error(`GitHub API ${res.status}: ${await res.text()}`);
  const json = await res.json();
  if (json.errors) throw new Error(JSON.stringify(json.errors));
  const u = json.data.user;
  if (!u) throw new Error(`No GitHub user "${login}"`);

  let avatar = null;
  try {
    const url = u.avatarUrl + (u.avatarUrl.includes('?') ? '&' : '?') + 's=200';
    const r = await fetch(url);
    avatar = `data:${r.headers.get('content-type') || 'image/png'};base64,${Buffer.from(await r.arrayBuffer()).toString('base64')}`;
  } catch { /* initials fallback */ }

  return {
    login: u.login,
    name: u.name || u.login,
    bio: u.bio || '',
    location: u.location || '',
    company: u.company || '',
    followers: u.followers.totalCount,
    repoCount: u.repositories.totalCount,
    avatar,
    repos: u.repositories.nodes.filter((r) => !r.isArchived).map(toRepo),
    pinned: (u.pinnedItems?.nodes || []).filter(Boolean).map(toRepo),
    weeks: u.contributionsCollection.contributionCalendar.weeks.map((w) =>
      w.contributionDays.map((d) => ({ date: d.date, count: d.contributionCount }))),
  };
}

function demoData() {
  const r = rng(42);
  const langs = [['TypeScript', '#3178c6'], ['JavaScript', '#f1e05a'], ['Python', '#3572A5'], ['Vue', '#41b883'], ['HTML', '#e34c26']];
  const names = ['pixel-forge', 'tiny-compiler', 'lab-notes', 'study-buddy', 'dotfiles', 'game-jam', 'api-sketch', 'cli-toys', 'ml-playground', 'blog'];
  const repos = names.map((name, i) => {
    const [lang, color] = langs[Math.floor(r() * langs.length)];
    return { name, description: 'Placeholder repository used for the preview render.', stars: Math.round(60 / (i + 1) ** 1.3), forks: Math.round(18 / (i + 1)), lang, color };
  });
  const weeks = [];
  const start = new Date(Date.UTC(2025, 11, 7));
  for (let w = 0; w < 53; w++) {
    const week = [];
    for (let d = 0; d < 7; d++) {
      const dt = new Date(start.getTime() + (w * 7 + d) * 864e5);
      const busy = Math.sin(w / 5) > -0.3;
      week.push({ date: dt.toISOString().slice(0, 10), count: busy && r() < 0.6 ? Math.floor(r() * r() * 16) : 0 });
    }
    weeks.push(week);
  }
  return {
    login: 'demo-user', name: 'Demo User',
    bio: 'Placeholder profile for previewing the aquarium. Real data appears once the workflow runs.',
    location: 'Somewhere, Earth', company: '', followers: 128, repoCount: 37, avatar: null, repos, pinned: repos.slice(0, 4), weeks,
  };
}

function streaks(weeks) {
  const days = weeks.flat();
  let longest = 0, run = 0;
  for (const d of days) { if (d.count > 0) { run++; longest = Math.max(longest, run); } else run = 0; }
  let cur = 0, i = days.length - 1;
  if (i >= 0 && days[i].count === 0) i--; // today may simply not have happened yet
  for (; i >= 0 && days[i].count > 0; i--) cur++;
  return { current: cur, longest, total: days.reduce((s, d) => s + d.count, 0) };
}

/* --------------------------------------------------------------- svg parts */

const COMMON_CSS = `
.m{font-family:ui-monospace,SFMono-Regular,'SF Mono',Menlo,Consolas,'Liberation Mono',monospace}
.s{font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',Helvetica,Arial,sans-serif}
@keyframes bob{0%{transform:translateY(-5px) rotate(-1.5deg)}100%{transform:translateY(5px) rotate(1.5deg)}}
@keyframes drift{0%{transform:translateY(0);opacity:0}15%{opacity:.9}100%{transform:translateY(-120px);opacity:0}}
@media (prefers-reduced-motion:reduce){*{animation:none!important}}`;

const COMMON_DEFS = `
<linearGradient id="cardbg" x1="0" y1="0" x2="1" y2="1"><stop offset="0" stop-color="#0c2d42"/><stop offset="1" stop-color="#040f18"/></linearGradient>
<linearGradient id="accent" x1="0" y1="0" x2="1" y2="0"><stop offset="0" stop-color="#4aa6bb" stop-opacity=".75"/><stop offset="1" stop-color="#4aa6bb" stop-opacity="0"/></linearGradient>
<linearGradient id="bar" x1="0" y1="0" x2="1" y2="0"><stop offset="0" stop-color="#1b7487"/><stop offset="1" stop-color="#33b0c4"/></linearGradient>`;

const svgWrap = (w, h, title, defs, css, body) =>
  `<svg xmlns="http://www.w3.org/2000/svg" width="${w}" height="${h}" viewBox="0 0 ${w} ${h}" role="img" aria-label="${esc(title)}">` +
  `<title>${esc(title)}</title><defs>${defs}</defs><style>${css}</style>${body}</svg>\n`;

// A fish drawn facing +x, centred on the origin, ~72 units long.
function fishArt({ color, label, wagDur, wagBegin }) {
  const body = mix(color, '#02080e', 0.36);
  const fin = mix(color, '#02080e', 0.52);
  const rim = mix(color, '#ffffff', 0.2);
  const wag =
    `<animateTransform attributeName="transform" type="rotate" values="-11 -20 0;11 -20 0;-11 -20 0" ` +
    `dur="${f(wagDur)}s" begin="${f(wagBegin)}s" repeatCount="indefinite" calcMode="spline" keyTimes="0;.5;1" keySplines=".4 0 .6 1;.4 0 .6 1"/>`;
  const badge = label
    ? `<rect x="-8" y="-6.5" width="17" height="13" rx="3" fill="#d6e5ec" fill-opacity=".85"/>` +
      `<text x="0.5" y="3" text-anchor="middle" class="m" font-size="7.5" font-weight="700" fill="${mix(color, '#000000', 0.5)}">${esc(label)}</text>`
    : '';
  return (
    `<g>${wag}<path d="M -20,0 L -43,-15 Q -36,0 -43,15 Z" fill="${fin}"/></g>` +
    `<path d="M -4,-13 Q 7,-28 19,-11 Z" fill="${fin}"/>` +
    `<path d="M 3,12 Q 9,23 17,12 Z" fill="${fin}"/>` +
    `<path d="M 30,0 C 24,-13 6,-17 -10,-12 C -16,-9 -20,-4 -22,0 C -20,4 -16,9 -10,12 C 6,17 24,13 30,0 Z" fill="${body}" stroke="${rim}" stroke-opacity=".35"/>` +
    `<path d="M 27,2 C 18,12 2,14 -10,10 C 2,8 17,6 27,2 Z" fill="#fff" fill-opacity=".05"/>` +
    `<path d="M 13,-9 Q 17,0 13,9" fill="none" stroke="#fff" stroke-opacity=".1"/>` +
    `<circle cx="21" cy="-3.5" r="3.1" fill="#cfe3ea" fill-opacity=".9"/><circle cx="21.9" cy="-3.5" r="1.5" fill="#030c14"/>` +
    badge
  );
}

/* ---------------------------------------------------------------- aquarium */

function renderAquarium(d) {
  const W = 830, H = 400, sandY = 350;
  const r = rng(hash(d.login));
  const css = [
    COMMON_CSS,
    `@keyframes rise{0%{transform:translate(0,0);opacity:0}8%{opacity:.6}50%{transform:translate(7px,-185px)}92%{opacity:.4}100%{transform:translate(-4px,-350px);opacity:0}}`,
    `@keyframes shaft{0%,100%{opacity:.45}50%{opacity:1}}`,
    `@keyframes fl{0%,46%{transform:scaleX(1)}50%,96%{transform:scaleX(-1)}100%{transform:scaleX(1)}}`,
  ];

  // light shafts
  let shafts = '';
  [[90, 70], [250, 50], [430, 80], [600, 56], [740, 64]].forEach(([x, w], i) => {
    shafts += `<polygon points="${x},0 ${x + w},0 ${x + w - 110},${sandY} ${x - 110},${sandY}" fill="url(#shaft)" style="animation:shaft ${f(8 + i * 1.7)}s ease-in-out ${f(-i * 1.9)}s infinite"/>`;
  });

  // seaweed: one blade per week, height follows that week's contributions
  const weeks = d.weeks.slice(-36);
  const sums = weeks.map((w) => w.reduce((s, x) => s + x.count, 0));
  const mx = Math.max(1, ...sums);
  const greens = ['#17543d', '#1b6347', '#144a35', '#1f6e4e'];
  let weed = '';
  sums.forEach((v, i) => {
    const x = 26 + (weeks.length > 1 ? (i * (W - 52)) / (weeks.length - 1) : (W - 52) / 2) + (r() - 0.5) * 8;
    const h = (46 + 112 * Math.sqrt(v / mx)) * (0.85 + r() * 0.3);
    const by = sandY + 10, k = 0.6 + r() * 0.5;
    const shape = (s) => `M${f(x)},${by} C${f(x - 9 * k * s)},${f(by - h * 0.33)} ${f(x + 11 * k * s)},${f(by - h * 0.66)} ${f(x + 2 * k * s)},${f(by - h)}`;
    weed +=
      `<path d="${shape(1)}" fill="none" stroke="${greens[Math.floor(r() * greens.length)]}" stroke-width="${f(3 + r() * 2.2)}" stroke-linecap="round" opacity="${f(0.65 + r() * 0.3)}">` +
      `<animate attributeName="d" dur="${f(4 + r() * 3.5)}s" begin="${f(-r() * 6)}s" repeatCount="indefinite" calcMode="spline" keyTimes="0;.5;1" keySplines=".45 0 .55 1;.45 0 .55 1" values="${shape(1)};${shape(-1)};${shape(1)}"/></path>`;
  });

  let pebbles = '';
  for (let i = 0; i < 16; i++) {
    pebbles += `<ellipse cx="${f(r() * W)}" cy="${f(sandY + 14 + r() * (H - sandY - 20))}" rx="${f(2 + r() * 4)}" ry="${f(1.2 + r() * 1.8)}" fill="#3a2e21" opacity="${f(0.35 + r() * 0.35)}"/>`;
  }

  // fish: top repos by stars, bigger = more stars
  const top = d.repos.slice(0, 10);
  const maxStars = Math.max(0, ...top.map((x) => x.stars));
  let fishSvg = '';
  [...top].map((repo, i) => ({ repo, i })).reverse().forEach(({ repo, i }) => {
    const t = maxStars > 0 ? Math.log1p(repo.stars) / Math.log1p(maxStars) : 0.4;
    const s = 0.78 + 1.0 * t;
    const margin = 52 * s;
    const D = clamp(150 + r() * 230, 120, W - 2 * margin - 10);
    const xa = margin + frac(i * 0.6180339 + 0.13) * (W - 2 * margin - D);
    const y = 72 + frac(i * 0.3819 + 0.37) * 205;
    const speed = (14 + r() * 10) * (1.3 - 0.25 * s);
    const T = (2 * D) / speed, delay = -r() * T;
    css.push(
      `@keyframes sw${i}{0%,100%{transform:translateX(0)}50%{transform:translateX(${f(D)}px)}}`,
      `.f${i} .sw{animation:sw${i} ${f(T)}s ease-in-out ${f(delay)}s infinite}`,
      `.f${i} .fl{animation:fl ${f(T)}s linear ${f(delay)}s infinite}`,
      `.f${i} .bb{animation:bob ${f(5 + r() * 4)}s ease-in-out ${f(-r() * 5)}s infinite alternate}`,
    );
    const color = repo.color || '#5e7f91';
    fishSvg +=
      `<g class="f${i}" transform="translate(${f(xa)},${f(y)})"><g class="sw"><g class="bb">` +
      `<g class="fl"><g transform="scale(${f(s)})">${fishArt({ color, label: repo.lang ? abbr(repo.lang) : '', wagDur: 0.6 + r() * 0.3, wagBegin: -r() })}</g></g>` +
      `<text y="${f(26 * s + 10)}" text-anchor="middle" class="m" font-size="9.2" fill="#8db0c0" fill-opacity=".8">${esc(trunc(repo.name, 16))}</text>` +
      `</g></g></g>`;
  });

  // bubbles: more commits in the last 30 days, more bubbles
  const last30 = d.weeks.flat().slice(-30).reduce((s, x) => s + x.count, 0);
  const nBub = clamp(Math.round(last30 / 2), 14, 55);
  let bubbles = '';
  for (let i = 0; i < nBub; i++) {
    const dur = 9 + r() * 10;
    bubbles += `<circle cx="${f(18 + r() * (W - 36))}" cy="${f(sandY - 4 + r() * 6)}" r="${f(1.4 + r() * 2.8)}" fill="#7fd0e0" fill-opacity=".05" stroke="#7fd0e0" stroke-opacity=".4" style="animation:rise ${f(dur)}s linear ${f(-r() * dur)}s infinite"/>`;
  }

  const defs = `
<linearGradient id="water" x1="0" y1="0" x2="0" y2="1"><stop offset="0" stop-color="#0b2538"/><stop offset=".55" stop-color="#061a28"/><stop offset="1" stop-color="#030c14"/></linearGradient>
<linearGradient id="shaft" x1="0" y1="0" x2="0" y2="1"><stop offset="0" stop-color="#9fe0f0" stop-opacity=".07"/><stop offset="1" stop-color="#9fe0f0" stop-opacity="0"/></linearGradient>
<linearGradient id="sand" x1="0" y1="0" x2="0" y2="1"><stop offset="0" stop-color="#2a2118"/><stop offset="1" stop-color="#120d09"/></linearGradient>
<radialGradient id="vig" cx=".5" cy=".45" r=".75"><stop offset=".55" stop-color="#000" stop-opacity="0"/><stop offset="1" stop-color="#000" stop-opacity=".55"/></radialGradient>
<clipPath id="tank"><rect width="${W}" height="${H}" rx="16"/></clipPath>`;

  const body =
    `<g clip-path="url(#tank)"><rect width="${W}" height="${H}" fill="url(#water)"/>${shafts}${weed}` +
    `<path d="M0,${sandY} C130,${sandY - 12} 250,${sandY + 8} 400,${sandY - 2} S650,${sandY - 12} 830,${sandY - 2} L830,${H} L0,${H} Z" fill="url(#sand)"/>${pebbles}` +
    `${fishSvg}${bubbles}<rect width="${W}" height="${H}" fill="url(#vig)"/>` +
    `<text x="22" y="30" class="m" font-size="10" letter-spacing="2.2" fill="#4f9fb3">AQUARIUM · @${esc(d.login.toUpperCase())}</text>` +
    `<text x="${W - 20}" y="${H - 14}" text-anchor="end" class="m" font-size="9.5" fill="#8f8068">fish = repos, by stars · seaweed = contributions · bubbles = the last 30 days</text></g>` +
    `<rect x=".5" y=".5" width="${W - 1}" height="${H - 1}" rx="16" fill="none" stroke="#1b4258" stroke-opacity=".9"/>`;

  return svgWrap(W, H, `Animated aquarium: every fish is one of ${d.login}'s repositories`, defs, css.join('\n'), body);
}

/* ------------------------------------------------------------ card helpers */

function makeCard(r) {
  let n = 0;
  return (x, y, w, h, inner, bubbles = true) => {
    const id = `cc${n++}`;
    let bub = '';
    for (let i = 0; bubbles && i < 3; i++) {
      const dur = 9 + r() * 8;
      bub += `<circle cx="${f(w - 70 + r() * 46)}" cy="${f(h - 16 - r() * 30)}" r="${f(1.6 + r() * 2.2)}" fill="none" stroke="#5fb8cc" stroke-opacity=".35" style="animation:drift ${f(dur)}s linear ${f(-r() * dur)}s infinite"/>`;
    }
    return (
      `<g transform="translate(${x},${y})"><clipPath id="${id}"><rect width="${w}" height="${h}" rx="18"/></clipPath>` +
      `<rect x=".5" y=".5" width="${w - 1}" height="${h - 1}" rx="18" fill="url(#cardbg)" stroke="#1d4560" stroke-opacity=".8"/>` +
      `<g clip-path="url(#${id})"><rect x="14" y="7" width="250" height="2" rx="1" fill="url(#accent)"/>${bub}</g>${inner}</g>`
    );
  };
}
const label = (x, y, t) => `<text x="${x}" y="${y}" class="m" font-size="9" letter-spacing="2.4" fill="#3fa6ba">${t}</text>`;

const icons = {
  star: (x, y) => `<path transform="translate(${x},${y})" d="M0,-5.2 L1.5,-1.6 L5.4,-1.4 L2.4,1 L3.3,4.8 L0,2.7 L-3.3,4.8 L-2.4,1 L-5.4,-1.4 L-1.5,-1.6Z" fill="#6fa5b6"/>`,
  fork: (x, y) => `<g transform="translate(${x},${y})" fill="none" stroke="#6fa5b6" stroke-width="1.4"><circle cx="-3.5" cy="-4" r="1.8"/><circle cx="3.5" cy="-4" r="1.8"/><circle cx="0" cy="4.5" r="1.8"/><path d="M-3.5,-2.2 V0 Q-3.5,1.5 0,1.5 Q3.5,1.5 3.5,0 V-2.2 M0,1.5 V2.7"/></g>`,
};

/* ----------------------------------------------------------------- profile */

function renderProfile(d) {
  const W = 830;
  const r = rng(hash(d.login) + 7);
  const card = makeCard(r);
  const css = [COMMON_CSS, `@keyframes ring{0%,100%{opacity:.55}50%{opacity:1}}`];

  // tank keeper
  const bio = wrap(d.bio, 80, 2);
  const meta = trunc([d.location, d.company, `${fmt(d.followers)} followers`, `${d.repoCount} repositories`].filter(Boolean).join('  ·  '), 96);
  const av = d.avatar
    ? `<clipPath id="av"><circle cx="${W - 84}" cy="75" r="41"/></clipPath><image href="${d.avatar}" x="${W - 125}" y="34" width="82" height="82" preserveAspectRatio="xMidYMid slice" clip-path="url(#av)"/>`
    : `<circle cx="${W - 84}" cy="75" r="41" fill="#0f3a50"/><text x="${W - 84}" y="87" text-anchor="middle" class="s" font-size="34" font-weight="700" fill="#5fb8cc">${esc(d.name.charAt(0).toUpperCase())}</text>`;
  const keeper = card(0, 0, W, 150,
    label(28, 34, 'TANK KEEPER') +
    `<text x="28" y="72" class="s" font-size="27" font-weight="700" fill="#e4f0f5">${esc(trunc(d.name, 34))}</text>` +
    bio.map((l, i) => `<text x="28" y="${96 + i * 18}" class="s" font-size="12.5" fill="#9bb9c7">${esc(l)}</text>`).join('') +
    `<text x="28" y="137" class="m" font-size="10.5" fill="#5f8497">${esc(meta)}</text>` +
    av + `<circle cx="${W - 84}" cy="75" r="44" fill="none" stroke="#2a8a9f" stroke-width="3" style="animation:ring 6s ease-in-out infinite"/>`, );

  // specimens
  const cw = 407, ch = 142, xs = [0, 423], ys = [164, 320];
  let specimens = '';
  d.repos.slice(0, 4).forEach((repo, i) => {
    const color = repo.color || '#5e7f91';
    const desc = wrap(repo.description || 'No description yet.', 40, 2);
    const sw = String(fmt(repo.stars)).length * 6.8, fw = String(fmt(repo.forks)).length * 6.8;
    let cx = 24, row = '';
    row += icons.star(cx + 5, 121) + `<text x="${cx + 14}" y="125" class="m" font-size="11" fill="#7fa3b4">${fmt(repo.stars)}</text>`;
    cx += 14 + sw + 16;
    row += icons.fork(cx + 5, 121) + `<text x="${cx + 14}" y="125" class="m" font-size="11" fill="#7fa3b4">${fmt(repo.forks)}</text>`;
    cx += 14 + fw + 18;
    if (repo.lang) {
      row += `<rect x="${cx}" y="112" width="17" height="17" rx="3" fill="${mix(color, '#02080e', 0.4)}" stroke="${mix(color, '#ffffff', 0.15)}" stroke-opacity=".4"/>` +
        `<text x="${cx + 8.5}" y="124" text-anchor="middle" class="m" font-size="7.5" font-weight="700" fill="#e1eef3">${esc(abbr(repo.lang))}</text>` +
        `<text x="${cx + 24}" y="125" class="m" font-size="11" fill="#7fa3b4">${esc(repo.lang)}</text>`;
    }
    const wagDur = 0.7 + r() * 0.3;
    const fishIcon =
      `<g transform="translate(${cw - 66},46)"><g style="animation:bob ${f(5 + r() * 3)}s ease-in-out ${f(-r() * 4)}s infinite alternate">` +
      `<g transform="scale(-1.1,1.1)">${fishArt({ color, label: '', wagDur, wagBegin: -r() })}</g></g></g>`;
    specimens += card(xs[i % 2], ys[Math.floor(i / 2)], cw, ch,
      label(24, 32, `SPECIMEN ${String(i + 1).padStart(2, '0')}`) +
      `<text x="24" y="62" class="s" font-size="16" font-weight="700" fill="#e4f0f5">${esc(trunc(repo.name, 24))}</text>` +
      desc.map((l, j) => `<text x="24" y="${84 + j * 15}" class="s" font-size="11.5" fill="#8fb0bf">${esc(l)}</text>`).join('') +
      row + fishIcon);
  });

  const rows = d.repos.length > 2 ? 2 : 1;
  const H = d.repos.length ? 164 + rows * ch + (rows - 1) * 14 : 150;
  return svgWrap(W, H, `${d.name}: profile and top repositories`, COMMON_DEFS, css.join('\n'), keeper + specimens);
}

/* ------------------------------------------------------------------- stats */

function renderStats(d) {
  const W = 830;
  const r = rng(hash(d.login) + 13);
  const card = makeCard(r);
  const css = [
    COMMON_CSS,
    `@keyframes tide{0%,100%{opacity:.7}50%{opacity:1}}`,
    `.tc{animation:tide 7s ease-in-out infinite}`,
  ];

  // pinned repositories (falls back to the top repos by stars when nothing is pinned)
  const pins = (d.pinned?.length ? d.pinned : d.repos).slice(0, 6);
  const rowH = 34;
  let rows = '';
  pins.forEach((repo, i) => {
    const cy = 70 + i * rowH;
    const color = repo.color || '#5e7f91';
    rows +=
      (i ? `<line x1="28" x2="802" y1="${cy - 17}" y2="${cy - 17}" stroke="#1d4560" stroke-opacity=".5"/>` : '') +
      `<text x="28" y="${cy + 4}" class="s" font-size="13.5" font-weight="700" fill="#e4f0f5">${esc(trunc(repo.name, 22))}</text>` +
      `<text x="222" y="${cy + 4}" class="s" font-size="11.5" fill="#8fb0bf">${esc(trunc(repo.description || 'No description yet.', 54))}</text>` +
      icons.star(590, cy) + `<text x="600" y="${cy + 4}" class="m" font-size="11" fill="#7fa3b4">${fmt(repo.stars)}</text>` +
      icons.fork(642, cy) + `<text x="652" y="${cy + 4}" class="m" font-size="11" fill="#7fa3b4">${fmt(repo.forks)}</text>` +
      (repo.lang
        ? `<rect x="696" y="${cy - 8.5}" width="17" height="17" rx="3" fill="${mix(color, '#02080e', 0.4)}" stroke="${mix(color, '#ffffff', 0.15)}" stroke-opacity=".4"/>` +
          `<text x="704.5" y="${cy + 3.5}" text-anchor="middle" class="m" font-size="7.5" font-weight="700" fill="#e1eef3">${esc(abbr(repo.lang))}</text>` +
          `<text x="720" y="${cy + 4}" class="m" font-size="11" fill="#7fa3b4">${esc(trunc(repo.lang, 10))}</text>`
        : '');
  });
  const wh = 70 + (Math.max(pins.length, 1) - 1) * rowH + 28;
  const water = card(0, 0, W, wh, label(28, 36, 'PINNED') + (rows || `<text x="28" y="80" class="s" font-size="13" fill="#8fb0bf">No repositories yet.</text>`), false);

  // tide chart
  const grid = d.weeks.slice(-26);
  const max = Math.max(1, ...grid.flat().map((x) => x.count));
  const lv = ['#0d2230', '#10404f', '#14606f', '#1d8396', '#38adc1'];
  let cells = '';
  grid.forEach((week, c) => {
    week.forEach((day, rr) => {
      const level = day.count === 0 ? 0 : Math.min(4, Math.ceil((day.count / max) * 4));
      const anim = level > 0 ? ` class="tc" style="animation-delay:${f(c * 0.16 + rr * 0.05)}s"` : '';
      cells += `<rect${anim} x="${28 + c * 18}" y="${56 + rr * 18}" width="14" height="14" rx="3" fill="${lv[level]}"/>`;
    });
  });
  const st = streaks(d.weeks);
  const stat = (y, k, v) =>
    `<text x="560" y="${y}" class="m" font-size="9" letter-spacing="1.6" fill="#6f93a4">${k}</text>` +
    `<text x="560" y="${y + 22}" class="s" font-size="20" font-weight="700" fill="#e4f0f5">${v}</text>`;
  const plural = (n, w) => `${n.toLocaleString('en-US')} ${w}${n === 1 ? '' : 's'}`;
  const tide = card(0, wh + 14, W, 212,
    label(28, 36, 'TIDE CHART') + cells +
    stat(70, 'DAYS SWIMMING', plural(st.current, 'day')) +
    stat(116, 'LONGEST SWIM', plural(st.longest, 'day')) +
    stat(162, 'BUBBLES, LAST 12 MONTHS', st.total.toLocaleString('en-US')));

  return svgWrap(W, wh + 14 + 212, `${d.name}: pinned repositories and contribution tide chart`, COMMON_DEFS, css.join('\n'), water + tide);
}

/* -------------------------------------------------------------------- main */

const login = args.user || process.env.GITHUB_REPOSITORY_OWNER;
if (!args.demo && !login) throw new Error('Pass --user <login> (or --demo).');
const data = args.demo ? demoData() : await loadProfile(login);

if (args.name) data.name = args.name;

const files = { aquarium: renderAquarium(data), profile: renderProfile(data), stats: renderStats(data) };
await mkdir(args.out, { recursive: true });
await Promise.all(Object.entries(files).map(([n, svg]) => writeFile(`${args.out}/${n}.svg`, svg)));

// GitHub's image proxy caches by URL, so stamp each image URL in the README with a content hash.
if (args.readme) {
  let text = await readFile(args.readme, 'utf8');
  for (const [n, svg] of Object.entries(files)) {
    const h = createHash('sha1').update(svg).digest('hex').slice(0, 8);
    text = text.replace(new RegExp(`${reEsc(args.out)}/${n}\\.svg(\\?v=[0-9a-f]+)?`, 'g'), `${args.out}/${n}.svg?v=${h}`);
  }
  await writeFile(args.readme, text);
}
console.log(`Wrote ${args.out}/{aquarium,profile,stats}.svg for ${data.login}${args.demo ? ' (demo data)' : ''}`);
