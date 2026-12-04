// Runs the inline 'actions/github-script' script from action.yml against a stubbed GitHub API, so release-selection
// edge cases can be tested without creating real releases, tags or comments in this repository.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

const ACTION_YML = new URL('../action.yml', import.meta.url);

function extractScript() {
  const lines = readFileSync(ACTION_YML, 'utf8').split('\n');
  const start = lines.findIndex((line) => /^\s*script: \|\s*$/.test(line));
  assert.notEqual(start, -1, "action.yml has no 'script: |' block");
  const body = [];
  let indent = null;
  for (const line of lines.slice(start + 1)) {
    if (line.trim() === '') {
      body.push('');
      continue;
    }
    const lineIndent = line.length - line.trimStart().length;
    indent ??= lineIndent;
    if (lineIndent < indent) {
      break;
    }
    body.push(line.slice(indent));
  }
  return body.join('\n');
}

const AsyncFunction = Object.getPrototypeOf(async function () {}).constructor;
const runScript = new AsyncFunction('github', 'context', 'core', 'process', extractScript());

const sha = (n) => String(n).repeat(40).slice(0, 40);
const published = (tag_name, n) => ({ id: n, tag_name, target_commitish: sha(n), draft: false, html_url: `https://example.test/${tag_name}` });
// release-drafter drafts target a branch and have no git tag until they are published.
const draft = (tag_name, id) => ({ id, tag_name, target_commitish: 'main', draft: true });

function notFound() {
  return Object.assign(new Error('Not Found'), { status: 404 });
}

// 'releases' is the 'listReleases' response, in API order.
async function run({ releases, tag, includeRegex = '.*', compareCommits }) {
  const calls = { compared: [], warnings: [], failures: [] };
  const tagged = new Set(releases.filter((r) => !r.draft).map((r) => r.tag_name));

  const github = {
    paginate: async (method) => {
      assert.equal(method, github.rest.repos.listReleases);
      return releases;
    },
    graphql: async () => ({ resource: { associatedPullRequests: { edges: [{ node: { number: 7 } }] } } }),
    rest: {
      repos: {
        listReleases: () => {},
        getReleaseByTag: async ({ tag: wanted }) => {
          const release = releases.find((r) => !r.draft && r.tag_name === wanted);
          if (!release) throw notFound();
          return { data: release };
        },
        compareCommits: async ({ base, head }) => {
          calls.compared.push(`${base}...${head}`);
          if (compareCommits) return compareCommits({ base, head });
          if (!tagged.has(base) || !tagged.has(head)) throw notFound();
          return { data: { commits: [{ sha: sha('c') }] } };
        },
      },
      git: { getCommit: async () => ({ data: {} }) },
      issues: { createComment: async () => ({ data: { id: 99 } }) },
    },
  };
  const context = {
    eventName: 'workflow_dispatch',
    repo: { owner: 'owner', repo: 'repo' },
    payload: { repository: { html_url: 'https://github.com/owner/repo' } },
  };
  const core = {
    warning: (message) => calls.warnings.push(message),
    setFailed: (message) => calls.failures.push(message),
  };
  const process = { env: { TAG: tag, INCLUDE_REGEX: includeRegex } };

  const originalLog = console.log;
  console.log = () => {};
  try {
    calls.result = await runScript(github, context, core, process);
  } finally {
    console.log = originalLog;
  }
  return calls;
}

const MONOREPO_REGEX = '^(.+@)?(0|[1-9]\\d*)\\.(0|[1-9]\\d*)\\.(0|[1-9]\\d*)$';

test('picks the previous release and comments on its pull requests', async () => {
  const { compared, failures, result } = await run({
    releases: [published('v1.1.0', 2), published('v1.0.0', 1)],
    tag: 'v1.1.0',
  });
  assert.deepEqual(failures, []);
  assert.deepEqual(compared, ['v1.0.0...v1.1.0']);
  assert.deepEqual(result, { comments: [{ pull_request: 7, comment_id: 99 }] });
});

// The failure reported in #12: an older draft for another module sorts below the current release.
test('skips a draft from another module that sorts between current and previous', async () => {
  const { compared, failures } = await run({
    releases: [published('notifier@0.19.0', 3), draft('posting-service@0.18.0', 100), published('notifier@0.18.0', 2)],
    tag: 'notifier@0.19.0',
    includeRegex: MONOREPO_REGEX,
  });
  assert.deepEqual(failures, []);
  assert.deepEqual(compared, ['notifier@0.18.0...notifier@0.19.0']);
});

test('ignores a draft newer than the current release', async () => {
  const { compared, failures } = await run({
    releases: [draft('v1.2.0', 100), published('v1.1.0', 2), published('v1.0.0', 1)],
    tag: 'v1.1.0',
  });
  assert.deepEqual(failures, []);
  assert.deepEqual(compared, ['v1.0.0...v1.1.0']);
});

test('ignores a stale draft that shares the current tag name', async () => {
  const { compared, failures } = await run({
    releases: [draft('v1.1.0', 100), published('v1.1.0', 2), published('v1.0.0', 1)],
    tag: 'v1.1.0',
  });
  assert.deepEqual(failures, []);
  assert.deepEqual(compared, ['v1.0.0...v1.1.0']);
});

test('falls back to a published release when the only include_regex match is a draft', async () => {
  const { compared, failures, warnings } = await run({
    releases: [published('app-v2', 3), draft('app-v1', 100), published('other-v1', 1)],
    tag: 'app-v2',
    includeRegex: '^app-',
  });
  assert.deepEqual(failures, []);
  assert.deepEqual(compared, ['other-v1...app-v2']);
  assert.ok(warnings.some((w) => w.includes('Falling back to "other-v1"')), warnings.join('\n'));
});

test('fails cleanly when only drafts precede the current release', async () => {
  const { compared, failures, result } = await run({
    releases: [published('v1.0.0', 1), draft('v0.9.0', 100)],
    tag: 'v1.0.0',
  });
  assert.deepEqual(compared, []);
  assert.equal(failures.length, 1);
  assert.match(failures[0], /at least one release prior to v1\.0\.0/);
  assert.deepEqual(result, { comments: [] });
});

test('reports a 404 from compareCommits instead of throwing', async () => {
  const { failures, result } = await run({
    releases: [published('v1.1.0', 2), published('v1.0.0', 1)],
    tag: 'v1.1.0',
    compareCommits: () => {
      throw notFound();
    },
  });
  assert.equal(failures.length, 1);
  assert.match(failures[0], /Unable to compare "v1\.0\.0\.\.\.v1\.1\.0".*404/);
  assert.deepEqual(result, { comments: [] });
});

test('rethrows other compareCommits errors', async () => {
  await assert.rejects(
    run({
      releases: [published('v1.1.0', 2), published('v1.0.0', 1)],
      tag: 'v1.1.0',
      compareCommits: () => {
        throw Object.assign(new Error('Server Error'), { status: 500 });
      },
    }),
    { status: 500 },
  );
});
