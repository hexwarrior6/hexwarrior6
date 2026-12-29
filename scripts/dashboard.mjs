// Generates a compact GitHub profile dashboard as two SVGs (dark + light).
// Usage: GITHUB_TOKEN=... node scripts/dashboard.mjs [login]
// No dependencies; requires Node 18+ (global fetch).

import { writeFile, readFile, mkdir } from "node:fs/promises";
import { createHash } from "node:crypto";

// Hex6 Sans Regular (4 KB woff2), embedded so it renders inside <img>. Regular weight only; never faux-bold it.
const HEX6_SANS = (await readFile(new URL("../assets/fonts/Hex6Sans-Regular.woff2", import.meta.url))).toString("base64");

const LOGIN = process.argv[2] || process.env.DASHBOARD_USER || "hexwarrior6";
const TOKEN = process.env.GITHUB_TOKEN;
const TZ = process.env.DASHBOARD_TZ || "Asia/Shanghai";
const OUT_DIR = process.env.DASHBOARD_OUT || "dashboard";
// Optional LLM caption (up to two lines) (any OpenAI-compatible endpoint; OpenRouter by default).
const LLM_KEY = process.env.LLM_API_KEY;
const LLM_MODEL = process.env.LLM_MODEL || "nvidia/nemotron-3.5-lightning:free";
const LLM_BASE = process.env.LLM_BASE_URL || "https://openrouter.ai/api/v1";
const INSIGHT_FILE = `${OUT_DIR}/insight.json`;
const INSIGHT_MAX = 200;

if (!TOKEN) {
  console.error("GITHUB_TOKEN is required");
  process.exit(1);
}

const QUERY = `
query ($login: String!, $prs: String!, $recentPrs: String!) {
  recent: search(query: $recentPrs, type: ISSUE, first: 15) {
    nodes { ... on PullRequest { title state merged createdAt updatedAt repository { nameWithOwner isPrivate } } }
  }
  search(query: $prs, type: ISSUE, first: 100) {
    nodes { ... on PullRequest { repository { nameWithOwner stargazerCount isPrivate } } }
  }
  user(login: $login) {
    id
    createdAt
    name
    login
    starredRepositories { totalCount }
    repositoriesContributedTo(contributionTypes: [COMMIT, PULL_REQUEST, ISSUE, REPOSITORY]) { totalCount }
    location
    company
    followers { totalCount }
    pullRequests { totalCount }
    issues { totalCount }
    repositories(ownerAffiliations: OWNER, isFork: false, privacy: PUBLIC, first: 100,
                 orderBy: { field: STARGAZERS, direction: DESC }) {
      totalCount
      nodes {
        name
        description
        stargazerCount
        primaryLanguage { name }
        languages(first: 10, orderBy: { field: SIZE, direction: DESC }) {
          edges { size node { name } }
        }
      }
    }
    contributionsCollection {
      totalCommitContributions
      totalPullRequestContributions
      totalIssueContributions
      restrictedContributionsCount
      commitContributionsByRepository(maxRepositories: 100) {
        contributions { totalCount }
        repository { name owner { login } isPrivate }
      }
      contributionCalendar {
        totalContributions
        weeks { contributionDays { date contributionCount } }
      }
    }
  }
}`;

const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];

async function gql(query, variables) {
  const res = await fetch("https://api.github.com/graphql", {
    method: "POST",
    headers: { Authorization: `bearer ${TOKEN}`, "Content-Type": "application/json" },
    body: JSON.stringify({ query, variables }),
  });
  const json = await res.json();
  if (!res.ok || json.errors) {
    throw new Error(`GraphQL error: ${JSON.stringify(json.errors || json)}`);
  }
  return json.data;
}

async function fetchData() {
  const data = await gql(QUERY, { login: LOGIN, prs: `author:${LOGIN} is:pr is:merged -user:${LOGIN}`, recentPrs: `author:${LOGIN} is:pr sort:updated-desc` });
  return { ...data.user, prSearch: data.search.nodes, recentPrs: data.recent.nodes };
}

// Default-branch commits authored by the user in the past year, per repo.
// Used only for aggregate fun facts (time of day, line counts); repo names of private repos are never rendered.
const HISTORY = `
query ($owner: String!, $name: String!, $author: ID!, $since: GitTimestamp!, $after: String) {
  repository(owner: $owner, name: $name) {
    defaultBranchRef { target { ... on Commit {
      history(first: 100, after: $after, since: $since, author: { id: $author }) {
        pageInfo { hasNextPage endCursor }
        nodes { authoredDate additions deletions messageHeadline }
      }
    } } }
  }
}`;

async function fetchCommits(user) {
  const since = new Date(Date.now() - 365 * 864e5).toISOString();
  const repos = user.contributionsCollection.commitContributionsByRepository.map((c) => c.repository);
  const out = [];
  const queue = [...repos];
  const worker = async () => {
    for (let r; (r = queue.shift()); ) {
      let after = null;
      for (let page = 0; page < 10; page++) {
        let h;
        try {
          const d = await gql(HISTORY, { owner: r.owner.login, name: r.name, author: user.id, since, after });
          h = d.repository?.defaultBranchRef?.target?.history;
        } catch (e) {
          console.warn(`skip ${r.owner.login}/${r.name}: ${e.message.slice(0, 120)}`);
        }
        if (!h) break;
        out.push(...h.nodes.map((c) => ({ ...c, repo: `${r.owner.login}/${r.name}`, private: r.isPrivate })));
        if (!h.pageInfo.hasNextPage) break;
        after = h.pageInfo.endCursor;
      }
    }
  };
  await Promise.all(Array.from({ length: 4 }, worker));
  return out;
}

function summarize(u, commits) {
  const cc = u.contributionsCollection;
  const days = cc.contributionCalendar.weeks.flatMap((w) => w.contributionDays);

  // Current streak counts back from the latest day; today may still be empty.
  let streak = 0;
  let i = days.length - 1;
  if (i >= 0 && days[i].contributionCount === 0) i--;
  for (; i >= 0 && days[i].contributionCount > 0; i--) streak++;
  let longest = 0, run = 0;
  for (const d of days) longest = Math.max(longest, (run = d.contributionCount > 0 ? run + 1 : 0));
  const activeDays = days.filter((d) => d.contributionCount > 0).length;

  // Last 12 calendar months (the oldest calendar month is usually partial, so drop it).
  const byMonth = new Map();
  for (const d of days) {
    const k = d.date.slice(0, 7);
    byMonth.set(k, (byMonth.get(k) || 0) + d.contributionCount);
  }
  const months = [...byMonth.entries()].slice(-12).map(([k, v]) => ({ key: k, value: v }));

  const repos = u.repositories.nodes;
  const stars = repos.reduce((s, r) => s + r.stargazerCount, 0);
  const langTotals = new Map();
  for (const r of repos) {
    for (const e of r.languages.edges) {
      langTotals.set(e.node.name, (langTotals.get(e.node.name) || 0) + e.size);
    }
  }
  const sorted = [...langTotals.entries()].sort((a, b) => b[1] - a[1]);
  const total = sorted.reduce((s, [, v]) => s + v, 0) || 1;
  const langs = sorted.slice(0, 3).map(([name, v]) => ({ name, pct: v / total }));
  const rest = 1 - langs.reduce((s, l) => s + l.pct, 0);
  if (rest > 0.005) langs.push({ name: "Other", pct: rest });

  // Own repos by stars (skip the profile README repo).
  const topRepos = repos
    .filter((r) => r.name.toLowerCase() !== u.login.toLowerCase() && r.stargazerCount > 0)
    .slice(0, 4)
    .map((r) => ({ name: r.name, desc: r.description || "", stars: r.stargazerCount, lang: r.primaryLanguage?.name || "" }));

  // Merged PRs to other people's public repos, grouped by repo, ranked by stars.
  const ext = new Map();
  for (const n of u.prSearch) {
    const r = n?.repository;
    if (!r || r.isPrivate) continue;
    const e = ext.get(r.nameWithOwner) || { name: r.nameWithOwner, stars: r.stargazerCount, prs: 0 };
    e.prs++;
    ext.set(r.nameWithOwner, e);
  }
  const notable = [...ext.values()].sort((a, b) => b.stars - a.stars || b.prs - a.prs).slice(0, 4);

  // Fun facts.
  const hourFmt = new Intl.DateTimeFormat("en-US", { timeZone: TZ, hour: "numeric", hourCycle: "h23" });
  const hours = Array(24).fill(0);
  for (const c of commits) hours[+hourFmt.format(new Date(c.authoredDate)) % 24]++;
  const peakHour = hours.indexOf(Math.max(...hours));
  const night = [22, 23, 0, 1, 2, 3].reduce((s, h) => s + hours[h], 0);
  const WEEKDAYS = ["Sunday", "Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday"];
  const byDow = Array(7).fill(0);
  for (const d of days) byDow[new Date(d.date + "T00:00:00Z").getUTCDay()] += d.contributionCount;
  const totalC = byDow.reduce((a, b) => a + b, 0) || 1;
  const best = days.reduce((a, b) => (b.contributionCount > a.contributionCount ? b : a), days[0]);
  const adds = commits.reduce((s, c) => s + c.additions, 0);
  const dels = commits.reduce((s, c) => s + c.deletions, 0);
  const sizes = commits.map((c) => c.additions + c.deletions).sort((a, b) => a - b);
  const median = sizes.length ? sizes[Math.floor(sizes.length / 2)] : 0;
  const home = cc.commitContributionsByRepository
    .filter((c) => !c.repository.isPrivate && c.repository.name.toLowerCase() !== u.login.toLowerCase())
    .sort((a, b) => b.contributions.totalCount - a.contributions.totalCount)[0];
  const joined = new Date(u.createdAt);
  const pct = (x) => `${Math.round(x * 100)}%`;
  const facts = [
    { label: "Peak hour", value: commits.length ? `${String(peakHour).padStart(2, "0")}:00` : "–" },
    { label: "Night owl · 22–04", value: commits.length ? pct(night / commits.length) : "–" },
    { label: "Busiest weekday", value: WEEKDAYS[byDow.indexOf(Math.max(...byDow))] },
    { label: "Weekend share", value: pct((byDow[0] + byDow[6]) / totalC) },
    { label: "Best day", value: `${best.contributionCount} · ${MONTHS[+best.date.slice(5, 7) - 1]} ${+best.date.slice(8)}` },
    { label: "Lines changed", value: `<tspan fill="ADD">+${short(adds)}</tspan> −${short(dels)}` , raw: true },
    { label: "Typical commit", value: `${median} lines` },
    ...(home ? [{ label: "Home base", value: home.repository.name }] : []),
    { label: "Contributed to", value: `${u.repositoriesContributedTo.totalCount} repos` },
    { label: "Stars given", value: fmt(u.starredRepositories.totalCount) },
    { label: "On GitHub since", value: `${MONTHS[joined.getUTCMonth()]} ${joined.getUTCFullYear()}` },
  ];

  return {
    login: u.login,
    hours,
    peakHour,
    commitCount: commits.length,
    facts,
    topRepos,
    notable,
    contributions: cc.contributionCalendar.totalContributions,
    activeDays,
    streak,
    longest,
    grid: [
      { label: "Commits", value: cc.totalCommitContributions },
      { label: "Pull requests", value: cc.totalPullRequestContributions },
      { label: "Issues", value: cc.totalIssueContributions },
      { label: "Stars earned", value: stars },
      { label: "Public repos", value: u.repositories.totalCount },
      { label: "Followers", value: u.followers.totalCount },
    ],
    months,
    langs,
  };
}

// Hex6 palette: ink #080B0C, paper #F7F5EF, orange #FF6A2B, slate #3A4652.
const THEMES = {
  dark: {
    bg: "#080B0C", line: "#1E262C", text: "#F7F5EF", muted: "#8A96A0", faint: "#5B6670",
    accent: "#FF6A2B", bar: "#2A333B",
    langs: ["#FF6A2B", "#F7F5EF", "#8A96A0", "#4E5B67", "#2A333B"],
    mark: "#F7F5EF",
  },
  light: {
    bg: "#F7F5EF", line: "#E3DFD5", text: "#080B0C", muted: "#3A4652", faint: "#8A929A",
    accent: "#FF6A2B", bar: "#D9D4C8",
    langs: ["#FF6A2B", "#080B0C", "#3A4652", "#8A929A", "#CFCAC0"],
    mark: "#080B0C",
  },
};

const esc = (s) =>
  String(s).replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]);
const fmt = (n) => n.toLocaleString("en-US");
const short = (n) => (n >= 1000 ? `${(n / 1000).toFixed(n >= 100000 ? 0 : 1).replace(/\.0$/, "")}k` : String(n));
// Rough text width in px: CJK glyphs are ~1em, Latin ~0.56em.
const textW = (s, size) => [...s].reduce((w, c) => w + (/[\u2E80-\uFFFF]/.test(c) ? 1 : 0.56) * size, 0);
function clip(s, size, max) {
  s = s.replace(/[\u{1F000}-\u{1FFFF}\u{2600}-\u{27BF}\u{FE0F}]/gu, "").replace(/\s+/g, " ").trim();
  if (textW(s, size) <= max) return s;
  let out = "";
  for (const c of s) {
    if (textW(out + c + "…", size) > max) break;
    out += c;
  }
  return out.trimEnd() + "…";
}

// Word-wrap into at most maxLines lines of perLine chars; the last line gets an ellipsis if it overflows.
function wrapText(s, perLine, maxLines) {
  const words = s.split(" ");
  const lines = [];
  let cur = "";
  for (let i = 0; i < words.length; i++) {
    const next = cur ? `${cur} ${words[i]}` : words[i];
    if (next.length <= perLine) { cur = next; continue; }
    if (lines.length === maxLines - 1) {
      let rest = words.slice(i).join(" ");
      let last = `${cur} ${rest}`.trim();
      if (last.length > perLine) last = last.slice(0, perLine - 1).replace(/\s+\S*$/, "") + "…";
      lines.push(last);
      return lines;
    }
    lines.push(cur);
    cur = words[i];
  }
  if (cur) lines.push(cur);
  return lines;
}

// 24×24 line icons (stroke 2, drawn at 14px) for the fun-facts rows.
const FACT_ICONS = {
  "Peak hour": '<circle cx="12" cy="12" r="9"/><path d="M12 7v5l3 2"/>',
  "Night owl · 22–04": '<path d="M20 14.5A8 8 0 1 1 9.5 4a6.5 6.5 0 0 0 10.5 10.5Z"/>',
  "Busiest weekday": '<rect x="3.5" y="5" width="17" height="15" rx="2"/><path d="M3.5 10h17M8 3v4M16 3v4"/>',
  "Weekend share": '<path d="M4 18v-5a2 2 0 0 1 2-2h12a2 2 0 0 1 2 2v5M4 18h16M6 11V8a2 2 0 0 1 2-2h8a2 2 0 0 1 2 2v3M6 18v2M18 18v2"/>',
  "Best day": '<path d="M8 4h8v5a4 4 0 0 1-8 0V4ZM8 6H5a3 3 0 0 0 3 3M16 6h3a3 3 0 0 1-3 3M12 13v4M8.5 20h7"/>',
  "Lines changed": '<path d="M12 4v8M8 8h8M8 18h8"/>',
  "Typical commit": '<circle cx="12" cy="12" r="3.5"/><path d="M3 12h5.5M15.5 12H21"/>',
  "Home base": '<path d="M4 11 12 4l8 7M6 9.5V20h12V9.5M10 20v-5h4v5"/>',
  "Contributed to": '<circle cx="6" cy="5.5" r="2.5"/><circle cx="6" cy="18.5" r="2.5"/><circle cx="18" cy="8" r="2.5"/><path d="M6 8v8M18 10.5c0 4-6 3-12 6"/>',
  "Stars given": '<path d="m12 3.5 2.6 5.3 5.9.9-4.3 4.1 1 5.8-5.2-2.7-5.2 2.7 1-5.8-4.3-4.1 5.9-.9L12 3.5Z"/>',
  "On GitHub since": '<path d="M4 20V5M4 5h13l-2.5 4L17 13H4"/>',
};

// Fixed Hex6 wordmark outlines (from Hex6VI assets/marks), drawn at the given height.
function wordmark(x, y, h, letters, six) {
  const s = h / 300;
  return `<g transform="translate(${x} ${y}) scale(${s.toFixed(5)}) translate(-40 -30)">
    <g fill="${letters}" fill-rule="evenodd">
      <path d="M46 106L115 56V177L230 142V110L295 43V269Q290 278 275 287L249 299H230V194L116 227V255L46 299Z"/>
      <path d="M384 128H448C490 128 514 151 514 190C514 217 495 235 466 235H369C373 249 381 256 398 256H510L474 299H384C335 299 306 268 306 217V210C306 160 336 128 384 128ZM368 194H456C456 181 452 174 443 174H386C375 174 370 181 368 194Z"/>
      <path d="M501 128H572L614 171L655 128H726L650 210L731 299H657L610 248L560 299H489L572 209Z"/>
    </g>
    <path transform="translate(-18.172 0)" fill="${six}" fill-rule="evenodd" d="M839.357 41H920L858.556 120H886C930 120 958 149 958 190V229C958 270 930 299 886 299H770.634L708 227V192ZM799 180L775 206V213L799 239H868C885 239 895 229 895 218V201C895 190 885 180 868 180Z"/>
  </g>`;
}

function render(d, t, updated) {
  const W = 840, BODY = 480, P = 22;
  const capLines = d.insight?.text ? wrapText(d.insight.text, Math.floor((W - 2 * P - 12) / (0.63 * 12)) - 2, 2).length : 0;
  const H = capLines ? BODY + 39 + capLines * 19 : BODY;
  const LX = P, LR = 290;                       // column A: stats
  const RX = 314, R = 568;                      // column B: repositories
  const FX = 592, FR = W - P;                   // column C: fun facts
  const font = `font-family="system-ui, -apple-system, 'Segoe UI', 'PingFang SC', 'Microsoft YaHei', sans-serif"`;
  const num = `style="font-variant-numeric: tabular-nums"`;
  const brand = `font-family="'Hex6 Sans', system-ui, sans-serif"`;
  const o = [];
  const hline = (x1, x2, y) => o.push(`<line x1="${x1}" y1="${y}" x2="${x2}" y2="${y}" stroke="${t.line}"/>`);
  const text = (x, y, s, { size = 11, fill = t.muted, anchor = "start", weight = 400, extra = "" } = {}) =>
    o.push(`<text x="${x}" y="${y}" font-size="${size}" font-weight="${weight}" fill="${fill}" text-anchor="${anchor}" ${extra}>${s}</text>`);

  o.push(`<svg xmlns="http://www.w3.org/2000/svg" width="${W}" height="${H}" viewBox="0 0 ${W} ${H}" ${font} role="img" aria-label="${esc(d.login)} GitHub dashboard">`);
  o.push(`<defs><style>@font-face{font-family:"Hex6 Sans";src:url(data:font/woff2;base64,${HEX6_SANS}) format("woff2");font-weight:400}</style></defs>`);
  o.push(`<rect x="0.5" y="0.5" width="${W - 1}" height="${H - 1}" rx="12" fill="${t.bg}" stroke="${t.line}"/>`);

  // Header.
  o.push(wordmark(P, 20, 17, t.mark, t.accent));
  text(P + 64, 33, `@${esc(d.login)}`, { size: 12.5 });
  text(FR, 33, `Updated ${updated}`, { fill: t.faint, anchor: "end" });
  hline(P, FR, 50);
  for (const x of [(LR + RX) / 2, (R + FX) / 2]) o.push(`<line x1="${x}" y1="66" x2="${x}" y2="${BODY - 22}" stroke="${t.line}"/>`);

  // ── Left column ──
  text(LX, 76, "Contributions in the past year");
  text(LX - 2, 118, fmt(d.contributions), { size: 46, fill: t.accent, extra: brand });
  text(LX, 136, `${d.activeDays} active days`, { fill: t.faint });
  [["Current streak", d.streak], ["Longest streak", d.longest]].forEach(([k, v], i) => {
    const y = 84 + i * 34;
    text(LR, y, k, { anchor: "end" });
    text(LR, y + 18, `${v}<tspan font-size="11" font-family="system-ui, sans-serif" fill="${t.faint}"> d</tspan>`, { size: 16.5, fill: t.text, anchor: "end", extra: brand });
  });
  hline(LX, LR, 154);

  const cw = (LR - LX) / 3;
  d.grid.forEach((s, i) => {
    const col = i % 3, row = Math.floor(i / 3);
    const x = LX + col * cw + (col ? 12 : 0), y = 176 + row * 46;
    if (col) o.push(`<line x1="${LX + col * cw}" y1="${y - 11}" x2="${LX + col * cw}" y2="${y + 20}" stroke="${t.line}"/>`);
    text(x, y, esc(s.label));
    text(x, y + 20, fmt(s.value), { size: 18.5, fill: t.text, extra: brand });
  });
  hline(LX, LR, 256);

  text(LX, 278, "Monthly activity");
  const bTop = 290, bH = 50, n = d.months.length, gap = 5;
  const bw = (LR - LX - gap * (n - 1)) / n;
  const mMax = Math.max(1, ...d.months.map((m) => m.value));
  d.months.forEach((m, i) => {
    const h = m.value ? Math.max(2, (m.value / mMax) * bH) : 1;
    const x = LX + i * (bw + gap);
    o.push(`<rect x="${x.toFixed(2)}" y="${(bTop + bH - h).toFixed(2)}" width="${bw.toFixed(2)}" height="${h.toFixed(2)}" rx="2" fill="${i === n - 1 ? t.accent : t.bar}"><title>${m.key}: ${m.value}</title></rect>`);
    text((x + bw / 2).toFixed(2), bTop + bH + 13, MONTHS[+m.key.slice(5) - 1][0], { size: 9.5, fill: t.faint, anchor: "middle" });
  });
  hline(LX, LR, 374);

  text(LX, 396, "Top languages · public repos");
  const by = 406, bwid = LR - LX;
  o.push(`<clipPath id="bar"><rect x="${LX}" y="${by}" width="${bwid}" height="6" rx="3"/></clipPath><g clip-path="url(#bar)">`);
  let bx = LX;
  d.langs.forEach((l, i) => {
    o.push(`<rect x="${bx.toFixed(2)}" y="${by}" width="${(l.pct * bwid).toFixed(2)}" height="6" fill="${t.langs[i]}"/>`);
    bx += l.pct * bwid;
  });
  o.push(`</g>`);
  d.langs.forEach((l, i) => {
    const x = LX + (i % 2) * (bwid / 2 + 6), y = by + 26 + Math.floor(i / 2) * 17;
    const colR = i % 2 ? LR : LX + bwid / 2 - 6;
    o.push(`<rect x="${x}" y="${y - 7}" width="7" height="7" rx="1.5" fill="${t.langs[i]}"/>`);
    text(x + 12, y, esc(l.name), { size: 11, fill: t.text });
    text(colR, y, `${(l.pct * 100).toFixed(0)}%`, { size: 11, fill: t.faint, anchor: "end", extra: num });
  });

  // ── Right column ──
  const RW = R - RX;
  const section = (y, title, hint) => {
    text(RX, y, title);
    if (hint) text(R, y, hint, { fill: t.faint, anchor: "end" });
  };
  const starCount = (y, v) => {
    text(R, y, `<tspan fill="${t.accent}" font-size="10.5">★</tspan> ${short(v)}`, { size: 11.5, fill: t.text, anchor: "end", extra: num });
  };

  section(76, "Top repositories", "by stars");
  d.topRepos.forEach((r, i) => {
    const y = 100 + i * 39;
    text(RX, y, esc(clip(r.name, 12.5, RW - 60)), { size: 12.5, weight: 600, fill: t.text });
    starCount(y, r.stars);
    const sub = [r.lang, r.desc].filter(Boolean).join(" · ");
    text(RX, y + 16, esc(clip(sub, 10.5, RW)), { size: 10.5, fill: t.faint });
  });
  hline(RX, R, 256);

  section(278, "Notable contributions", "merged PRs");
  if (!d.notable.length) text(RX, 302, "No merged PRs to other repos yet", { fill: t.faint });
  d.notable.forEach((r, i) => {
    const y = 302 + i * 39;
    const [owner, name] = r.name.split("/");
    const ownerTxt = clip(owner, 12.5, RW * 0.45);
    text(RX, y, `<tspan fill="${t.muted}" font-weight="400">${esc(ownerTxt)}/</tspan>${esc(clip(name, 12.5, RW - 60 - textW(ownerTxt + "/", 12.5)))}`, { size: 12.5, weight: 600, fill: t.text });
    starCount(y, r.stars);
    text(RX, y + 16, `${r.prs} merged PR${r.prs > 1 ? "s" : ""}`, { size: 10.5, fill: t.faint });
  });

  // ── Fun facts column ──
  text(FX, 76, "Commit clock");
  text(FR, 76, `${fmt(d.commitCount)} commits`, { fill: t.faint, anchor: "end" });
  const cTop = 88, cH = 34, cg = 2;
  const cbw = (FR - FX - cg * 23) / 24;
  const hMax = Math.max(1, ...d.hours);
  d.hours.forEach((v, h) => {
    const bh = v ? Math.max(2, (v / hMax) * cH) : 1;
    const x = FX + h * (cbw + cg);
    o.push(`<rect x="${x.toFixed(2)}" y="${(cTop + cH - bh).toFixed(2)}" width="${cbw.toFixed(2)}" height="${bh.toFixed(2)}" rx="1.5" fill="${h === d.peakHour ? t.accent : t.bar}"><title>${h}:00 · ${v}</title></rect>`);
  });
  [0, 6, 12, 18].forEach((h) => text((FX + h * (cbw + cg)).toFixed(2), cTop + cH + 13, String(h).padStart(2, "0"), { size: 9.5, fill: t.faint }));
  text(FR, cTop + cH + 13, "24", { size: 9.5, fill: t.faint, anchor: "end" });
  hline(FX, FR, 154);

  text(FX, 176, "Fun facts");
  const rows = d.facts.slice(0, 10);
  const rTop = 202, rStep = (BODY - 32 - rTop) / (rows.length - 1);
  rows.forEach((f, i) => {
    const y = rTop + i * rStep;
    const icon = FACT_ICONS[f.label];
    if (icon) o.push(`<g transform="translate(${FX - 1} ${y - 11}) scale(${(14 / 24).toFixed(4)})" fill="none" stroke="${t.faint}" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">${icon}</g>`);
    text(FX + (icon ? 17 : 0), y, esc(f.label), { size: 11 });
    const v = f.raw ? f.value.replace("ADD", t.accent) : esc(clip(f.value, 12, FR - FX - 96));
    text(FR, y, v, { size: 12, weight: 600, fill: t.text, anchor: "end", extra: num });
  });

  // ── LLM caption footer: label row + typewriter line, so it reads as freshly generated ──
  if (d.insight?.text) {
    const ins = d.insight;
    hline(P, FR, BODY - 8);
    const mono = `font-family="ui-monospace, SFMono-Regular, Menlo, Consolas, monospace"`;
    const y1 = BODY + 13, y2 = BODY + 35;

    // Label chip.
    const chip = `AI TAKE #${ins.take || 1}`;
    const chipW = chip.length * 6.0 + 22;
    o.push(`<rect x="${P}.5" y="${y1 - 10.5}" width="${chipW}" height="15" rx="7.5" fill="none" stroke="${t.accent}"/>`);
    o.push(`<path d="M${P + 9} ${y1 - 7.3} l1.3 2.7 l2.7 1.3 l-2.7 1.3 l-1.3 2.7 l-1.3 -2.7 l-2.7 -1.3 l2.7 -1.3 z" fill="${t.accent}"/>`);
    text(P + 16, y1, chip, { size: 9.5, weight: 600, fill: t.accent, extra: `${mono} letter-spacing="0.4"` });

    // Meta: model + when it was rewritten.
    const model = (ins.model || LLM_MODEL).split("/").pop().replace(/:.*$/, "").replace(/-\d+b(-a\d+b)?$/i, "");
    const when = ins.generatedAt
      ? new Intl.DateTimeFormat("en-CA", { timeZone: TZ, year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", hourCycle: "h23" })
          .format(new Date(ins.generatedAt)).replace(",", "")
      : "";
    text(P + chipW + 10, y1, `${ins.voice ? `${esc(ins.voice)} mode · ` : ""}written by ${esc(model)} from your latest commits · rewrites itself on new activity`, { size: 10.5, fill: t.faint });
    if (when) text(FR, y1, esc(when), { size: 10.5, fill: t.faint, anchor: "end", extra: num });

    // Typewriter reveal over up to two wrapped lines, then a blinking cursor.
    // Each clip rect's static width is "fully visible", so renderers without SMIL still show the text.
    // Each line uses one animation starting at t=0 that holds at 0 until its turn, so nothing flashes.
    const cw = 0.6 * 12, perLine = Math.floor((FR - P - 12) / (0.63 * 12)) - 2;
    const lines = wrapText(ins.text, perLine, 2);
    const step = 0.03, delay = 0.4;
    const total = delay + lines.reduce((s, ln) => s + (ln.length + 2) * step, 0);
    const full = FR - P + 20;
    let start = delay, lastX = P, lastY = y2;
    lines.forEach((ln, li) => {
      const y = y2 + li * 19, n = ln.length + 2;
      const keys = [0], vals = [0];
      for (let i = 0; i <= n; i++) {
        keys.push((start + i * step) / total);
        vals.push(i === n ? full : i * cw);
      }
      keys.push(1); vals.push(full);
      o.push(`<clipPath id="type${li}"><rect x="${P}" y="${y - 13}" width="${full}" height="18"><animate attributeName="width" dur="${total.toFixed(2)}s" begin="0s" fill="freeze" calcMode="discrete" keyTimes="${keys.map((k) => Math.min(1, k).toFixed(4)).join(";")}" values="${vals.map((v) => v.toFixed(1)).join(";")}"/></rect></clipPath>`);
      const lead = li === 0 ? `<tspan fill="${t.accent}">› </tspan>` : "  ";
      o.push(`<text x="${P}" y="${y}" font-size="12" fill="${t.text}" ${mono} xml:space="preserve" clip-path="url(#type${li})">${lead}${esc(ln)}</text>`);
      start += n * step;
      lastX = P + n * cw + 3;
      lastY = y;
    });
    o.push(`<rect x="${lastX.toFixed(1)}" y="${lastY - 10}" width="6.5" height="12" fill="${t.accent}" opacity="0">` +
      `<animate attributeName="opacity" values="1;1;0;0" keyTimes="0;0.5;0.5;1" dur="1s" begin="${total.toFixed(2)}s" repeatCount="indefinite"/></rect>`);
  }

  o.push(`</svg>`);
  return o.join("\n");
}

// ── LLM caption ──
// Only aggregate numbers and public repo names are sent; private commit messages and repo names never leave.
// Recent activity only: the last 7 days (or the latest 15 commits if the week was quiet).
// Public commits/PRs are sent with repo name and title; private ones only as anonymous counts.
function insightInput(d, commits, user) {
  const local = new Intl.DateTimeFormat("en-US", { timeZone: TZ, weekday: "short", month: "short", day: "numeric", hour: "2-digit", minute: "2-digit", hourCycle: "h23" });
  const now = Date.now(), week = 7 * 864e5;
  const sorted = [...commits].sort((a, b) => b.authoredDate.localeCompare(a.authoredDate));
  let recent = sorted.filter((c) => now - Date.parse(c.authoredDate) < week);
  if (recent.length < 5) recent = sorted.slice(0, 15);
  const pub = recent.filter((c) => !c.private).slice(0, 25);
  const priv = recent.filter((c) => c.private);
  const span = recent.length ? Math.ceil((now - Date.parse(recent[recent.length - 1].authoredDate)) / 864e5) : 0;
  const prs = (user.recentPrs || [])
    .filter((p) => p?.repository && !p.repository.isPrivate && now - Date.parse(p.updatedAt) < 14 * 864e5)
    .slice(0, 8)
    .map((p) => ({ repo: p.repository.nameWithOwner, title: p.title, status: p.merged ? "merged" : p.state.toLowerCase(), opened: local.format(new Date(p.createdAt)) }));
  return {
    now: local.format(new Date()),
    windowDays: span,
    currentStreakDays: d.streak,
    recentCommits: {
      total: recent.length,
      linesAdded: recent.reduce((s, c) => s + c.additions, 0),
      linesDeleted: recent.reduce((s, c) => s + c.deletions, 0),
      public: pub.map((c) => ({ repo: c.repo, message: c.messageHeadline, when: local.format(new Date(c.authoredDate)), lines: `+${c.additions}/-${c.deletions}` })),
      privateWork: priv.length
        ? { commits: priv.length, repos: new Set(priv.map((c) => c.repo)).size, times: priv.slice(0, 15).map((c) => local.format(new Date(c.authoredDate))) }
        : null,
    },
    recentPullRequests: prs,
  };
}

function cleanCaption(s) {
  s = String(s || "")
    .replace(/<think>[\s\S]*?<\/think>/g, "")
    .replace(/[\u{1F000}-\u{1FFFF}\u{2600}-\u{27BF}\u{FE0F}]/gu, "")
    .replace(/\s+/g, " ")
    .trim()
    .replace(/^["'“”‘’]+|["'“”‘’]+$/g, "")
    .trim();
  if (s.length > INSIGHT_MAX) s = s.slice(0, INSIGHT_MAX - 1).replace(/\s+\S*$/, "") + "…";
  return s;
}

// Each take picks a random voice so captions don't settle into one tone. Label is shown on the card.
const VOICES = [
  { label: "roast", brief: "a stand-up comic doing a light roast of their coding habits: deadpan, a bit savage, never mean about the person" },
  { label: "code review", brief: "a brutally honest senior reviewer leaving one comment on their week, dry and passive-aggressive" },
  { label: "nature doc", brief: "a hushed nature-documentary narrator observing this developer in the wild" },
  { label: "sportscast", brief: "an over-excited sports commentator calling the highlight of their week" },
  { label: "patch notes", brief: "self-deprecating release notes, e.g. 'Fixed: ... Known issue: ...'" },
  { label: "weather", brief: "a TV weather forecast where commits are the weather" },
  { label: "horoscope", brief: "a smug horoscope that is suspiciously accurate about their commits" },
  { label: "therapist", brief: "a gently concerned therapist noticing patterns (odd hours, rewrites, abandoned branches)" },
];

async function generateCaption(input, voice) {
  const res = await fetch(`${LLM_BASE}/chat/completions`, {
    method: "POST",
    signal: AbortSignal.timeout(120_000),
    headers: {
      Authorization: `Bearer ${LLM_KEY}`,
      "Content-Type": "application/json",
      "HTTP-Referer": `https://github.com/${LOGIN}`,
      "X-Title": `${LOGIN} profile dashboard`,
    },
    body: JSON.stringify({
      model: LLM_MODEL,
      temperature: 1.0,
      max_tokens: 4000,
      reasoning: { effort: "low", exclude: true },
      messages: [
        {
          role: "system",
          content:
            "You write the punchline caption at the bottom of a developer's GitHub profile card. Strangers read it, so it must be funny on its own. " +
            "The data is what this developer did in the last few days: recent commits (message, repo, local time, size), " +
            "anonymous private work (counts and times only) and recent pull requests. " +
            `Voice for this take: ${voice.brief}. ` +
            "Find the single funniest real detail (a 4 AM fix, a commit that deletes more than it adds, rebuilding the same thing twice, " +
            "a tiny PR to a huge repo, a suspiciously quiet stretch, commit messages that say 'fix' five times) and land a joke on it. " +
            "Be specific: name the repo or quote a few words of a commit message. Prefer a twist or punchline at the end. " +
            "Roast the habits, never the person; nothing about appearance, identity or health. " +
            "Private work may only be referred to vaguely (e.g. 'something secret'), never guessed at. " +
            `Rules: English, one or two short sentences, at most ${INSIGHT_MAX - 40} characters total, no emoji, no hashtags, ` +
            "no quotes around the whole thing, no line breaks, do not invent facts that are not in the data, " +
            "avoid bland summaries like 'busy week' or 'keep it up'. Output only the caption.",
        },
        { role: "user", content: JSON.stringify(input) },
      ],
    }),
  });
  const json = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(`LLM HTTP ${res.status}: ${JSON.stringify(json).slice(0, 200)}`);
  const text = cleanCaption(json.choices?.[0]?.message?.content);
  if (!text) {
    const c = json.choices?.[0];
    throw new Error(`LLM returned empty content (finish_reason=${c?.finish_reason}, usage=${JSON.stringify(json.usage)}, error=${JSON.stringify(json.error || c?.error || null)})`);
  }
  return text;
}

// Regenerate when the underlying data or model changes; on any failure keep the previous caption.
async function resolveInsight(d, commits, user) {
  const input = insightInput(d, commits, user);
  // Fingerprint ignores the clock so the caption only changes when the activity itself changes.
  const { now: _now, windowDays: _w, ...stable } = input;
  const fingerprint = createHash("sha256").update(JSON.stringify(stable)).digest("hex").slice(0, 16);
  if (process.env.DASHBOARD_DEBUG) console.log(JSON.stringify(input, null, 2));
  let cached = null;
  try {
    cached = JSON.parse(await readFile(INSIGHT_FILE, "utf8"));
  } catch {}
  if (cached?.text && cached.fingerprint === fingerprint && cached.model === LLM_MODEL) return cached;
  if (!LLM_KEY) {
    console.log("LLM_API_KEY not set; keeping previous caption");
    return cached;
  }
  try {
    const pool = VOICES.filter((v) => v.label !== cached?.voice);
    const voice = pool[Math.floor(Math.random() * pool.length)];
    // Free reasoning models sometimes return an empty message; one retry usually succeeds.
    let text;
    for (let attempt = 1; attempt <= 2 && !text; attempt++) {
      try {
        text = await generateCaption(input, voice);
      } catch (e) {
        if (attempt === 2) throw e;
        console.warn(`caption attempt ${attempt} failed: ${e.message}`);
      }
    }
    const next = { fingerprint, text, voice: voice.label, model: LLM_MODEL, generatedAt: new Date().toISOString(), take: (cached?.take || 0) + 1 };
    await mkdir(OUT_DIR, { recursive: true });
    await writeFile(INSIGHT_FILE, JSON.stringify(next, null, 2) + "\n");
    console.log(`caption [${voice.label}]: ${text}`);
    return next;
  } catch (e) {
    console.warn(`caption generation failed, keeping previous: ${e.message}`);
    return cached;
  }
}

const user = await fetchData();
if (!user) throw new Error(`User ${LOGIN} not found`);
const commits = await fetchCommits(user);
const data = summarize(user, commits);
data.insight = await resolveInsight(data, commits, user);
const updated = new Intl.DateTimeFormat("en-CA", { timeZone: TZ, year: "numeric", month: "2-digit", day: "2-digit" }).format(new Date());

await mkdir(OUT_DIR, { recursive: true });
for (const [name, theme] of Object.entries(THEMES)) {
  const file = `${OUT_DIR}/dashboard-${name}.svg`;
  await writeFile(file, render(data, theme, updated) + "\n");
  console.log(`wrote ${file}`);
}
