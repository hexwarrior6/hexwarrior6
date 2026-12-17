// Generates a compact GitHub profile dashboard as two SVGs (dark + light).
// Usage: GITHUB_TOKEN=... node scripts/dashboard.mjs [login]
// No dependencies; requires Node 18+ (global fetch).

import { writeFile, mkdir } from "node:fs/promises";

const LOGIN = process.argv[2] || process.env.DASHBOARD_USER || "hexwarrior6";
const TOKEN = process.env.GITHUB_TOKEN;
const TZ = process.env.DASHBOARD_TZ || "Asia/Shanghai";
const OUT_DIR = process.env.DASHBOARD_OUT || "dashboard";

if (!TOKEN) {
  console.error("GITHUB_TOKEN is required");
  process.exit(1);
}

const QUERY = `
query ($login: String!, $prs: String!) {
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
  const data = await gql(QUERY, { login: LOGIN, prs: `author:${LOGIN} is:pr is:merged -user:${LOGIN}` });
  return { ...data.user, prSearch: data.search.nodes };
}

// Default-branch commits authored by the user in the past year, per repo.
// Used only for aggregate fun facts (time of day, line counts); repo names of private repos are never rendered.
const HISTORY = `
query ($owner: String!, $name: String!, $author: ID!, $since: GitTimestamp!, $after: String) {
  repository(owner: $owner, name: $name) {
    defaultBranchRef { target { ... on Commit {
      history(first: 100, after: $after, since: $since, author: { id: $author }) {
        pageInfo { hasNextPage endCursor }
        nodes { authoredDate additions deletions }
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
        out.push(...h.nodes);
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
  const W = 840, H = 480, P = 22;
  const LX = P, LR = 290;                       // column A: stats
  const RX = 314, R = 568;                      // column B: repositories
  const FX = 592, FR = W - P;                   // column C: fun facts
  const font = `font-family="system-ui, -apple-system, 'Segoe UI', 'PingFang SC', 'Microsoft YaHei', sans-serif"`;
  const num = `style="font-variant-numeric: tabular-nums"`;
  const o = [];
  const hline = (x1, x2, y) => o.push(`<line x1="${x1}" y1="${y}" x2="${x2}" y2="${y}" stroke="${t.line}"/>`);
  const text = (x, y, s, { size = 11, fill = t.muted, anchor = "start", weight = 400, extra = "" } = {}) =>
    o.push(`<text x="${x}" y="${y}" font-size="${size}" font-weight="${weight}" fill="${fill}" text-anchor="${anchor}" ${extra}>${s}</text>`);

  o.push(`<svg xmlns="http://www.w3.org/2000/svg" width="${W}" height="${H}" viewBox="0 0 ${W} ${H}" ${font} role="img" aria-label="${esc(d.login)} GitHub dashboard">`);
  o.push(`<rect x="0.5" y="0.5" width="${W - 1}" height="${H - 1}" rx="12" fill="${t.bg}" stroke="${t.line}"/>`);

  // Header.
  o.push(wordmark(P, 20, 17, t.mark, t.accent));
  text(P + 64, 33, `@${esc(d.login)}`, { size: 12.5 });
  text(FR, 33, `Updated ${updated}`, { fill: t.faint, anchor: "end" });
  hline(P, FR, 50);
  for (const x of [(LR + RX) / 2, (R + FX) / 2]) o.push(`<line x1="${x}" y1="66" x2="${x}" y2="${H - 22}" stroke="${t.line}"/>`);

  // ── Left column ──
  text(LX, 76, "Contributions in the past year");
  text(LX - 2, 116, fmt(d.contributions), { size: 40, weight: 600, fill: t.accent, extra: num });
  text(LX, 136, `${d.activeDays} active days`, { fill: t.faint });
  [["Current streak", d.streak], ["Longest streak", d.longest]].forEach(([k, v], i) => {
    const y = 84 + i * 34;
    text(LR, y, k, { anchor: "end" });
    text(LR, y + 18, `${v}<tspan font-size="11" font-weight="400" fill="${t.faint}"> d</tspan>`, { size: 16, weight: 600, fill: t.text, anchor: "end", extra: num });
  });
  hline(LX, LR, 154);

  const cw = (LR - LX) / 3;
  d.grid.forEach((s, i) => {
    const col = i % 3, row = Math.floor(i / 3);
    const x = LX + col * cw + (col ? 12 : 0), y = 176 + row * 46;
    if (col) o.push(`<line x1="${LX + col * cw}" y1="${y - 11}" x2="${LX + col * cw}" y2="${y + 20}" stroke="${t.line}"/>`);
    text(x, y, esc(s.label));
    text(x, y + 20, fmt(s.value), { size: 18, weight: 600, fill: t.text, extra: num });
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
  const rTop = 202, rStep = (H - 32 - rTop) / (rows.length - 1);
  rows.forEach((f, i) => {
    const y = rTop + i * rStep;
    text(FX, y, esc(f.label), { size: 11 });
    const v = f.raw ? f.value.replace("ADD", t.accent) : esc(clip(f.value, 12, FR - FX - 96));
    text(FR, y, v, { size: 12, weight: 600, fill: t.text, anchor: "end", extra: num });
  });

  o.push(`</svg>`);
  return o.join("\n");
}

const user = await fetchData();
if (!user) throw new Error(`User ${LOGIN} not found`);
const commits = await fetchCommits(user);
const data = summarize(user, commits);
const updated = new Intl.DateTimeFormat("en-CA", { timeZone: TZ, year: "numeric", month: "2-digit", day: "2-digit" }).format(new Date());

await mkdir(OUT_DIR, { recursive: true });
for (const [name, theme] of Object.entries(THEMES)) {
  const file = `${OUT_DIR}/dashboard-${name}.svg`;
  await writeFile(file, render(data, theme, updated) + "\n");
  console.log(`wrote ${file}`);
}
