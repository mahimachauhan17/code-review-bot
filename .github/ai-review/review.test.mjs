import assert from 'node:assert/strict';
import { test } from 'node:test';
import { limits, selectDiffs } from './diffs.mjs';
import { reviewMarker, validateFindings } from './findings.mjs';
import { reviewPullRequest } from './review.mjs';

const headSha = 'a'.repeat(40);
const baseSha = 'b'.repeat(40);
const file = {
  filename: 'src/shipping.mjs',
  additions: 1,
  deletions: 1,
  patch: '@@ -38,3 +38,3 @@\n function isFreeShipping(totalCents) {\n-  return totalCents >= FREE_SHIPPING_CENTS;\n+  return totalCents > FREE_SHIPPING_CENTS;\n }',
};
const finding = {
  path: file.filename,
  line: 39,
  side: 'RIGHT',
  severity: 'medium',
  title: 'Preserve free shipping at the threshold',
  impact: 'Customers who spend exactly the threshold are now charged for shipping.',
  fix: 'Use the inclusive comparison and add a test for a cart whose total equals the threshold.',
};

function setup({
  prChanges = [], reviewPage = [], secondReviewPage, files = [file], secondFilesPage,
  findings = [finding], rejectInline = false, openAIStatus = 200,
} = {}) {
  const calls = [];
  let prReads = 0;
  const hasNext = { headers: { link: '<https://api.github.com/example?page=2>; rel="next"' } };

  async function fetchImpl(url, init) {
    const { origin, pathname, searchParams } = new URL(url);
    const body = init.body && JSON.parse(init.body);
    calls.push({ origin, pathname, method: init.method, body, headers: init.headers });

    if (origin === 'https://api.openai.com') {
      if (openAIStatus !== 200) return Response.json({ error: 'private details' }, { status: openAIStatus });
      return Response.json({ status: 'completed', output: [
        { type: 'reasoning' },
        { type: 'message', content: [{ type: 'output_text', text: JSON.stringify({ findings }) }] },
      ] });
    }

    assert.equal(origin, 'https://api.github.com');
    const route = '/repos/acme/store/pulls/42';
    if (pathname === route) {
      return Response.json({
        state: 'open', draft: false, head: { sha: headSha }, base: { sha: baseSha },
        changed_files: files.length + (secondFilesPage?.length ?? 0),
        ...prChanges[prReads++],
      });
    }
    const secondPage = searchParams.get('page') === '2';
    if (pathname === `${route}/files`) {
      return secondPage ? Response.json(secondFilesPage) : Response.json(files, secondFilesPage && hasNext);
    }
    assert.equal(pathname, `${route}/reviews`);
    if (init.method === 'GET') {
      return secondPage ? Response.json(secondReviewPage) : Response.json(reviewPage, secondReviewPage && hasNext);
    }
    if (rejectInline && body.comments) {
      return Response.json({ errors: [{ field: 'line', code: 'invalid' }] }, { status: 422 });
    }
    return Response.json({ id: 1234 }, { status: 200 });
  }

  const run = () => reviewPullRequest({
    repository: 'acme/store', number: 42, headSha,
    githubToken: 'github-test', openAIKey: 'openai-test', fetchImpl,
  });
  const posts = () => calls.filter(call => call.origin === 'https://api.github.com' && call.method === 'POST');
  const modelCall = () => calls.find(call => call.origin === 'https://api.openai.com');
  return { run, posts, modelCall };
}

test('submits a single advisory review at verified added and deleted lines', async () => {
  const { run, posts, modelCall } = setup({
    files: [{ filename: 'image.png' }],
    secondFilesPage: [file],
    findings: [finding, { ...finding, side: 'LEFT', severity: 'high', title: '<img src=x> @maintainer' },
      { ...finding, line: 40 }, { ...finding, path: 'unseen.mjs' }, finding],
  });
  assert.deepEqual(await run(), { status: 'posted', id: 1234, inlineCount: 2, findings: 2, reviewedFiles: 1 });
  assert.equal(posts().length, 1);
  const { body: payload, headers } = posts()[0];
  assert.equal(payload.event, 'COMMENT');
  assert.equal(payload.commit_id, headSha);
  assert.match(payload.body, /^<!-- ai-code-review:v1 -->/);
  assert.match(payload.body, /Reviewed 1 of 2 changed files/);
  assert.match(payload.body, /Filtered out 3/);
  assert.deepEqual(payload.comments.map(({ path, side, line }) => [path, side, line]), [
    [file.filename, 'LEFT', 39], [file.filename, 'RIGHT', 39],
  ]);
  assert.ok(payload.comments[0].body.includes('\\<img'));
  assert.ok(!payload.comments[0].body.includes('@maintainer'));
  assert.equal(headers.Authorization, 'Bearer github-test');

  const model = modelCall();
  assert.equal(model.pathname, '/v1/responses');
  assert.equal(model.headers.Authorization, 'Bearer openai-test');
  assert.equal(model.body.store, false);
  assert.equal(model.body.text.format.strict, true);
  assert.equal(model.body.tools, undefined);
  assert.deepEqual(JSON.parse(model.body.input), { files: [{ path: file.filename, patch: file.patch }] });
});

test('deduplicates only submitted bot reviews for the same commit across pages', async () => {
  const existing = { commit_id: headSha, state: 'COMMENTED', user: { login: 'github-actions[bot]' }, body: reviewMarker };
  const ignored = [{ ...existing, user: { login: 'contributor' } }, { ...existing, state: 'PENDING' }];
  const { run, posts, modelCall } = setup({ reviewPage: ignored, secondReviewPage: [existing] });
  assert.deepEqual(await run(), { status: 'duplicate' });
  assert.equal(posts().length, 0);
  assert.equal(modelCall(), undefined);
  const withoutBotReview = setup({ reviewPage: ignored });
  assert.equal((await withoutBotReview.run()).status, 'posted');
});

test('does not send a stale diff to the model or post a stale review', async () => {
  const changedHead = { head: { sha: 'c'.repeat(40) } };
  const changedBase = { base: { sha: 'd'.repeat(40) } };
  const staleDiff = setup({ prChanges: [{}, changedBase] });
  assert.equal((await staleDiff.run()).status, 'stale');
  assert.equal(staleDiff.modelCall(), undefined);
  assert.equal(staleDiff.posts().length, 0);
  const staleReview = setup({ prChanges: [{}, {}, changedHead] });
  assert.equal((await staleReview.run()).status, 'stale');
  assert.ok(staleReview.modelCall());
  assert.equal(staleReview.posts().length, 0);
});

test('includes findings in the review body when GitHub rejects inline anchors', async () => {
  const { run, posts } = setup({ rejectInline: true });
  assert.deepEqual(await run(), { status: 'posted', id: 1234, inlineCount: 0, findings: 1, reviewedFiles: 1 });
  const [initial, fallback] = posts();
  assert.equal(posts().length, 2);
  assert.ok(initial.body.comments);
  assert.equal(fallback.body.comments, undefined);
  assert.match(fallback.body.body, /new line 39/);
  assert.match(fallback.body.body, /Preserve free shipping at the threshold/);
});

test('reports partial coverage and rejects truncated patches', () => {
  const diff = selectDiffs([
    file,
    { ...file, filename: 'partial-a.mjs', patch: file.patch.split('\n').slice(0, -1).join('\n') },
    { ...file, filename: 'partial-b.mjs', deletions: 2 },
    { filename: 'subsystem/package-lock.json', patch: file.patch },
    { ...file, filename: 'oversized.mjs', patch: 'x'.repeat(limits.patchBytes + 1) },
    { filename: 'photo.png' },
  ], 9);
  assert.equal(diff.selected.length, 1);
  assert.deepEqual(diff.omitted, { filtered: 1, unavailable: 3, budget: 1, unlisted: 3 });
});

test('locates deletions and additions across hunks with zero-length ranges', () => {
  const diff = selectDiffs([{
    ...file,
    patch: '@@ -4,1 +3,0 @@\n-old\n@@ -9,0 +9,1 @@\n+new\n\\ No newline at end of file',
  }], 1);
  const anchors = diff.anchors.get(file.filename);
  assert.deepEqual([...anchors.LEFT], [4]);
  assert.deepEqual([...anchors.RIGHT], [9]);
});

test('enforces the comment limit after ranking verified findings', () => {
  const filenames = Array.from({ length: 12 }, (_, i) => `${i}.mjs`);
  const diff = selectDiffs(filenames.map(filename => ({ ...file, filename })), filenames.length);
  const findings = filenames.map(path => ({ ...finding, path }));
  findings.at(-1).severity = 'high';
  const result = validateFindings({ findings }, diff.anchors);
  assert.equal(result.comments.length, limits.comments);
  assert.equal(result.comments[0].path, filenames.at(-1));
  assert.equal(result.discarded, 4);
});

test('distinguishes a clean review, an empty diff, and a provider failure', async () => {
  const clean = setup({ findings: [] });
  await clean.run();
  assert.match(clean.posts()[0].body.body, /No actionable findings/);
  assert.equal(clean.posts()[0].body.comments, undefined);

  const empty = setup({ files: [{ filename: 'photo.png' }] });
  await empty.run();
  assert.equal(empty.modelCall(), undefined);
  assert.match(empty.posts()[0].body.body, /no complete, eligible diffs/);

  const failed = setup({ openAIStatus: 429 });
  await assert.rejects(failed.run, { message: 'OpenAI returned HTTP 429.' });
  assert.equal(failed.posts().length, 0);
});
