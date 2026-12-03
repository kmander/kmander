// Builds the stats card on the GitHub profile (assets/stats-dark.svg and assets/stats-light.svg).
// Runs daily from .github/workflows/update-stats.yml. Only counts are written, never repo names.

import { readFile, writeFile, mkdir } from "node:fs/promises";

const TOKEN = process.env.STATS_TOKEN;
const LOGIN = process.env.GH_LOGIN || "kmander";
const ORG = process.env.STATS_ORG || "YucaApp";
const OUT_DIR = process.env.OUT_DIR || "assets";
const MOCK = process.env.MOCK_DATA; // path to a JSON fixture, for local testing only

// ---------- GitHub API ----------

async function gql(query, variables = {}) {
  const res = await fetch("https://api.github.com/graphql", {
    method: "POST",
    headers: {
      Authorization: `bearer ${TOKEN}`,
      "Content-Type": "application/json",
      "User-Agent": "profile-stats",
    },
    body: JSON.stringify({ query, variables }),
  });
  const json = await res.json();
  if (!res.ok || json.errors) throw new Error(`GitHub API error: ${JSON.stringify(json.errors || json)}`);
  return json.data;
}

// Commits per calendar year, private ones included.
async function fetchYearlyCommits(createdAt, now) {
  const years = [];
  for (let y = new Date(createdAt).getUTCFullYear(); y <= now.getUTCFullYear(); y++) {
    const to = y === now.getUTCFullYear() ? now.toISOString() : `${y}-12-31T23:59:59Z`;
    const d = await gql(
      `query($login: String!, $from: DateTime!, $to: DateTime!) {
        user(login: $login) {
          contributionsCollection(from: $from, to: $to) { totalCommitContributions restrictedContributionsCount }
        }
      }`,
      { login: LOGIN, from: `${y}-01-01T00:00:00Z`, to }
    );
    const c = d.user.contributionsCollection;
    years.push({ year: y, commits: c.totalCommitContributions + c.restrictedContributionsCount });
  }
  return years;
}

async function fetchUser() {
  const { user } = await gql(
    `query($login: String!) {
      user(login: $login) {
        createdAt
        contributionsCollection {
          contributionCalendar { weeks { contributionDays { date contributionCount } } }
        }
      }
    }`,
    { login: LOGIN }
  );
  return user;
}

// Every repo in the org (the profile repo itself isn't counted).
async function fetchRepos() {
  const repos = [];
  for (const [owner, field] of [[ORG, "organization"]]) {
    let after = null;
    do {
      const data = await gql(
        `query($owner: String!, $after: String) {
          ${field}(login: $owner) {
            repositories(first: 100, after: $after, ownerAffiliations: OWNER) {
              pageInfo { hasNextPage endCursor }
              nodes { isPrivate isFork languages { totalSize } }
            }
          }
        }`,
        { owner, after }
      );
      const page = data[field].repositories;
      repos.push(...page.nodes);
      after = page.pageInfo.hasNextPage ? page.pageInfo.endCursor : null;
    } while (after);
  }
  return repos;
}

async function loadData(now) {
  if (MOCK) return JSON.parse(await readFile(MOCK, "utf8"));
  if (!TOKEN) {
    console.error("STATS_TOKEN is not set. Add it under Settings > Secrets and variables > Actions.");
    process.exit(1);
  }
  const user = await fetchUser();
  const [yearly, repos] = await Promise.all([fetchYearlyCommits(user.createdAt, now), fetchRepos()]);
  const daily = user.contributionsCollection.contributionCalendar.weeks
    .flatMap((w) => w.contributionDays)
    .map((d) => ({ date: d.date, count: d.contributionCount }));
  return { yearly, daily, repos };
}

// ---------- Numbers ----------

const fmt = (n) => Math.round(n).toLocaleString("en-GB");

// Short form for big numbers: 1,412,345 -> "1.4M", 86,000 -> "86K".
function compact(n) {
  if (n >= 1e6) return `${(n / 1e6).toFixed(n >= 1e7 ? 0 : 1).replace(/\.0$/, "")}M`;
  if (n >= 1e3) return `${Math.round(n / 1e3)}K`;
  return fmt(n);
}

// Lines of code are estimated from GitHub's per-repo code size (which already leaves out
// vendored, generated and docs files), at about 40 bytes per line. Forks aren't counted.
const BYTES_PER_LINE = 40;

function insights({ yearly, daily, repos }, now) {
  // Skip empty years before the first commit.
  const first = yearly.findIndex((y) => y.commits > 0);
  const years = first === -1 ? yearly : yearly.slice(first);
  const total = years.reduce((a, y) => a + y.commits, 0);

  // The year things took off: first year with 500+ commits and at least double the best year before it.
  let boom = null;
  let bestSoFar = 0;
  for (const y of years) {
    if (y.commits >= 500 && y.commits >= bestSoFar * 2) {
      boom = y.year;
      break;
    }
    bestSoFar = Math.max(bestSoFar, y.commits);
  }

  // Current streak; nothing yet today doesn't break it.
  const days = daily.filter((d) => d.date <= now.toISOString().slice(0, 10));
  let streak = 0;
  let i = days.length - 1;
  if (i >= 0 && days[i].count === 0) i--;
  for (; i >= 0 && days[i].count > 0; i--) streak++;

  return {
    years,
    total,
    boom,
    streak,
    thisYear: now.getUTCFullYear(),
    priv: repos.filter((r) => r.isPrivate).length,
    pub: repos.filter((r) => !r.isPrivate).length,
    loc: repos.filter((r) => !r.isFork).reduce((a, r) => a + (r.languages?.totalSize || 0), 0) / BYTES_PER_LINE,
  };
}

// ---------- SVG ----------

const THEMES = {
  dark: {
    bg: "#0d1117",
    border: "#30363d",
    text: "#f0f6fc",
    muted: "#9198a1",
    quiet: "#3a3f4b",
    tiles: ["#2a1f3d", "#3a2418", "#3a1a2c", "#16283a", "#16302a"],
    hotA: "#ff5f8f",
    hotB: "#ffb547",
  },
  light: {
    bg: "#ffffff",
    border: "#d1d9e0",
    text: "#1f2328",
    muted: "#59636e",
    quiet: "#d9dce3",
    tiles: ["#f3ecff", "#fff1e6", "#ffe8f0", "#e8f3ff", "#e6f7ef"],
    hotA: "#f43f74",
    hotB: "#ff9f1c",
  },
};

// Tile icons: Lucide (https://lucide.dev), ISC licence. 24x24 outlines, inlined so the card needs no dependencies.
const ICONS = {
  rocket:
    '<path d="M12 15v5s3.03-.55 4-2c1.08-1.62 0-5 0-5"/><path d="M4.5 16.5c-1.5 1.26-2 5-2 5s3.74-.5 5-2c.71-.84.7-2.13-.09-2.91a2.18 2.18 0 0 0-2.91-.09"/><path d="M9 12a22 22 0 0 1 2-3.95A12.88 12.88 0 0 1 22 2c0 2.72-.78 7.5-6 11a22.4 22.4 0 0 1-4 2z"/><path d="M9 12H4s.55-3.03 2-4c1.62-1.08 5 .05 5 .05"/>',
  flame: '<path d="M12 3q1 4 4 6.5t3 5.5a1 1 0 0 1-14 0 5 5 0 0 1 1-3 1 1 0 0 0 5 0c0-2-1.5-3-1.5-5q0-2 2.5-4"/>',
  lock: '<rect width="18" height="11" x="3" y="11" rx="2" ry="2"/><path d="M7 11V7a5 5 0 0 1 10 0v4"/>',
  code: '<polyline points="16 18 22 12 16 6"/><polyline points="8 6 2 12 8 18"/>',
  globe: '<circle cx="12" cy="12" r="10"/><path d="M12 2a14.5 14.5 0 0 0 0 20 14.5 14.5 0 0 0 0-20"/><path d="M2 12h20"/>',
};

const esc = (s) => String(s).replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");

function renderSvg(ins, theme) {
  const t = THEMES[theme];
  const W = 880;
  const H = 432;
  const out = [];
  out.push(
    `<svg xmlns="http://www.w3.org/2000/svg" width="${W}" height="${H}" viewBox="0 0 ${W} ${H}" font-family="-apple-system, BlinkMacSystemFont, 'Segoe UI', Inter, Helvetica, Arial, sans-serif">`,
    `<defs><linearGradient id="hot" x1="0" y1="1" x2="0" y2="0"><stop offset="0" stop-color="${t.hotA}"/><stop offset="1" stop-color="${t.hotB}"/></linearGradient></defs>`,
    `<rect x="0.5" y="0.5" width="${W - 1}" height="${H - 1}" rx="20" fill="${t.bg}" stroke="${t.border}"/>`
  );

  // Tiles
  const tiles = [
    { icon: "rocket", big: fmt(ins.total), label: "commits" },
    { icon: "flame", big: fmt(ins.streak), label: "day streak" },
    { icon: "code", big: compact(ins.loc), label: "lines of code" },
    { icon: "lock", big: fmt(ins.priv), label: "private repos" },
    { icon: "globe", big: fmt(ins.pub), label: "public repos" },
  ];
  const gap = 12;
  const tw = (W - 64 - gap * (tiles.length - 1)) / tiles.length;
  tiles.forEach((tile, i) => {
    const x = 32 + i * (tw + gap);
    out.push(
      `<rect x="${x}" y="28" width="${tw}" height="88" rx="16" fill="${t.tiles[i]}"/>`,
      `<g transform="translate(${x + tw - 38} 50) scale(1.0)" fill="none" stroke="${t.text}" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">${ICONS[tile.icon]}</g>`,
      `<text x="${x + 16}" y="74" font-size="${tile.big.length > 4 ? 28 : 34}" font-weight="800" fill="${t.text}">${esc(tile.big)}</text>`,
      `<text x="${x + 16}" y="97" font-size="14" fill="${t.muted}">${esc(tile.label)}</text>`
    );
  });

  // Chart: one chunky bar per year
  const cx = 32;
  const cw = W - 64;
  const base = 372;
  const top = 172;
  const ch = base - top;
  const n = ins.years.length;
  const slot = cw / n;
  const bw = Math.min(40, slot * 0.66);
  const max = Math.max(1, ...ins.years.map((y) => y.commits));
  const boomIdx = ins.years.findIndex((y) => y.year === ins.boom);
  const barH = (c) => Math.max(6, (c / max) * ch);

  out.push(`<text x="${cx}" y="152" font-size="15" font-weight="600" fill="${t.muted}">Commits per year</text>`);

  ins.years.forEach((y, i) => {
    const hot = boomIdx !== -1 && i >= boomIdx;
    const h = barH(y.commits);
    const x = cx + i * slot + (slot - bw) / 2;
    out.push(
      `<rect x="${x.toFixed(1)}" y="${(base - h).toFixed(1)}" width="${bw.toFixed(1)}" height="${h.toFixed(1)}" rx="${Math.min(10, bw / 2, h / 2).toFixed(1)}" fill="${hot ? "url(#hot)" : t.quiet}"/>`,
      `<text x="${(x + bw / 2).toFixed(1)}" y="${base + 24}" font-size="13.5" text-anchor="middle" fill="${t.muted}">${hot ? y.year : `'${String(y.year).slice(2)}`}</text>`
    );
    // Count above every bar; the highlighted years get a slightly stronger label.
    out.push(
      `<text x="${(x + bw / 2).toFixed(1)}" y="${(base - h - 7).toFixed(1)}" font-size="13"${hot ? ' font-weight="600"' : ""} text-anchor="middle" fill="${hot ? t.text : t.muted}">${fmt(y.commits)}</text>`
    );
  });

  out.push(`</svg>`);
  return out.join("\n");
}

// ---------- Main ----------

async function main() {
  const now = process.env.NOW ? new Date(process.env.NOW) : new Date();
  const ins = insights(await loadData(now), now);
  await mkdir(OUT_DIR, { recursive: true });
  for (const theme of Object.keys(THEMES)) {
    await writeFile(`${OUT_DIR}/stats-${theme}.svg`, renderSvg(ins, theme));
  }
  console.log(`Done: ${fmt(ins.total)} commits, ${ins.streak}-day streak, ${ins.priv} private / ${ins.pub} public repos, ~${compact(ins.loc)} lines of code.`);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
