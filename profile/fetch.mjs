// Reads public GitHub data for the user in config.json and saves it to profile/data/github.json.
import { mkdir, readFile, writeFile } from 'node:fs/promises';

const token = process.env.GITHUB_TOKEN;
if (!token) {
  console.log('No GITHUB_TOKEN set: skipping the fetch. Cards will use the last fetched data, or sample data.');
  process.exit(0);
}

const config = JSON.parse(await readFile(new URL('config.json', import.meta.url), 'utf8'));
const login = config.username;

async function gql(query, variables = {}) {
  const res = await fetch('https://api.github.com/graphql', {
    method: 'POST',
    headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json', 'User-Agent': 'profile-cards' },
    body: JSON.stringify({ query, variables: { login, ...variables } }),
  });
  if (!res.ok) throw new Error(`GitHub API answered ${res.status}: ${(await res.text()).slice(0, 300)}`);
  const { data, errors } = await res.json();
  if (errors?.length) throw new Error(`GitHub API error: ${errors.map((e) => e.message).join('; ')}`);
  if (!data.user) throw new Error(`GitHub user "${login}" not found`);
  return data.user;
}

const user = await gql(`query($login: String!) {
  user(login: $login) {
    followers { totalCount }
    pullRequests { totalCount }
    issues { totalCount }
    contributionsCollection {
      contributionYears
      contributionCalendar {
        totalContributions
        weeks { contributionDays { date contributionCount contributionLevel } }
      }
    }
  }
}`);

// A contributions collection covers one year at most, so all-time commits are added up year by year.
const years = user.contributionsCollection.contributionYears;
const perYear = years.length
  ? await gql(`query($login: String!) { user(login: $login) { ${years
      .map((y) => `y${y}: contributionsCollection(from: "${y}-01-01T00:00:00Z", to: "${y}-12-31T23:59:59Z") { totalCommitContributions }`)
      .join('\n')} } }`)
  : {};

const repos = [];
let after = null;
let repoCount = 0;
do {
  const { repositories } = await gql(
    `query($login: String!, $after: String) {
      user(login: $login) {
        repositories(first: 100, after: $after, ownerAffiliations: OWNER, isFork: false, privacy: PUBLIC) {
          totalCount
          pageInfo { hasNextPage endCursor }
          nodes {
            stargazerCount
            languages(first: 50, orderBy: { field: SIZE, direction: DESC }) { edges { size node { name } } }
          }
        }
      }
    }`,
    { after },
  );
  repos.push(...repositories.nodes);
  repoCount = repositories.totalCount;
  after = repositories.pageInfo.hasNextPage ? repositories.pageInfo.endCursor : null;
} while (after);

const languages = {};
for (const repo of repos)
  for (const { size, node } of repo.languages.edges) languages[node.name] = (languages[node.name] ?? 0) + size;

const LEVELS = ['NONE', 'FIRST_QUARTILE', 'SECOND_QUARTILE', 'THIRD_QUARTILE', 'FOURTH_QUARTILE'];
const calendar = user.contributionsCollection.contributionCalendar;
const data = {
  username: login,
  fetchedAt: new Date().toISOString(),
  commits: Object.values(perYear).reduce((sum, y) => sum + y.totalCommitContributions, 0),
  pullRequests: user.pullRequests.totalCount,
  issues: user.issues.totalCount,
  stars: repos.reduce((sum, r) => sum + r.stargazerCount, 0),
  repos: repoCount,
  followers: user.followers.totalCount,
  languages,
  calendar: {
    total: calendar.totalContributions,
    days: calendar.weeks.flatMap((w) =>
      w.contributionDays.map((d) => ({
        date: d.date,
        count: d.contributionCount,
        level: LEVELS.indexOf(d.contributionLevel),
      })),
    ),
  },
};

await mkdir(new URL('data/', import.meta.url), { recursive: true });
await writeFile(new URL('data/github.json', import.meta.url), JSON.stringify(data, null, 2) + '\n');
console.log(`Saved data for ${login}: ${data.commits} commits, ${data.repos} repos, ${data.calendar.total} contributions this year.`);
