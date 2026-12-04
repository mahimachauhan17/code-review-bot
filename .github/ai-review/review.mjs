import { readFile } from 'node:fs/promises';
import { limits, selectDiffs } from './diffs.mjs';
import { format, instructions, reviewBody, reviewMarker, validateFindings } from './findings.mjs';

const defaultModel = 'gpt-5-mini';
const githubUrl = 'https://api.github.com';
const openAIUrl = 'https://api.openai.com/v1/responses';

class HttpError extends Error {
  constructor(service, status, requestId, data) {
    super(`${service} returned HTTP ${status}${requestId ? ` (request ${requestId})` : ''}.`);
    this.status = status;
    this.data = data;
  }
}

async function requestJson(fetchImpl, { service, url, token, body, timeout, headers }) {
  const response = await fetchImpl(url, {
    method: body ? 'POST' : 'GET',
    headers: {
      Authorization: `Bearer ${token}`,
      Accept: 'application/json',
      ...(body && { 'Content-Type': 'application/json' }),
      ...headers,
    },
    body: body && JSON.stringify(body),
    redirect: 'error',
    signal: AbortSignal.timeout(timeout),
  });
  const data = await response.json().catch(() => null);
  if (!response.ok) {
    const requestId = response.headers.get('x-github-request-id') ?? response.headers.get('x-request-id');
    throw new HttpError(service, response.status, requestId, data);
  }
  if (data === null) throw new Error(`${service} returned an unreadable response.`);
  return { data, headers: response.headers };
}

async function* pages(github, route, perPage) {
  for (let page = 1; ; page++) {
    const { data, headers } = await github(`${route}?per_page=${perPage}&page=${page}`);
    if (!Array.isArray(data)) throw new Error('GitHub returned an invalid list response.');
    yield data;
    if (!headers.get('link')?.includes('rel="next"')) return;
  }
}

async function alreadyReviewed(github, route, headSha) {
  for await (const reviews of pages(github, `${route}/reviews`, 100)) {
    if (reviews.some(review => review.commit_id === headSha &&
      review.user?.login === 'github-actions[bot]' &&
      review.state === 'COMMENTED' && review.body?.startsWith(reviewMarker))) return true;
  }
  return false;
}

function sameRevision(pr, headSha, baseSha) {
  return pr.state === 'open' && !pr.draft && pr.head?.sha === headSha &&
    (baseSha === undefined || pr.base?.sha === baseSha);
}

async function getFindings(fetchImpl, apiKey, model, selected) {
  const { data } = await requestJson(fetchImpl, {
    service: 'OpenAI',
    url: openAIUrl,
    token: apiKey,
    timeout: 120_000,
    body: {
      model,
      store: false,
      instructions,
      input: JSON.stringify({ files: selected }),
      text: { format },
      max_output_tokens: 8000,
    },
  });

  if (data.status !== 'completed') throw new Error('OpenAI did not complete the review.');
  const parts = data.output?.flatMap(item => item.type === 'message' ? item.content : []) ?? [];
  if (parts.some(part => part.type === 'refusal')) throw new Error('OpenAI declined the review.');
  const output = parts.filter(part => part.type === 'output_text').map(part => part.text).join('');
  try {
    return JSON.parse(output);
  } catch {
    throw new Error('OpenAI returned unreadable review findings.');
  }
}

function rejectedInlineLocation(error) {
  if (!(error instanceof HttpError) || error.status !== 422) return false;
  const details = JSON.stringify(error.data ?? '');
  return /(?:line|position|path|commit_id).{0,60}(?:diff|pull request|invalid)|(?:diff|pull request).{0,60}(?:line|position|path)|"field":"(?:line|position|side|path)"/i.test(details);
}

export async function reviewPullRequest({
  repository, number, headSha, githubToken, openAIKey, model = defaultModel, fetchImpl = fetch,
}) {
  if (!/^[\w.-]+\/[\w.-]+$/.test(repository ?? '') || !Number.isSafeInteger(number) || number < 1 ||
      !/^[a-f0-9]{40}$/.test(headSha ?? '')) {
    throw new Error('The GitHub event does not identify a valid pull request and commit.');
  }
  if (!githubToken) throw new Error('GITHUB_TOKEN is required.');
  if (!openAIKey) throw new Error('Add OPENAI_API_KEY to the repository’s GitHub Actions secrets.');

  const route = `/repos/${repository}/pulls/${number}`;
  const github = (path, body) => requestJson(fetchImpl, {
    service: 'GitHub',
    url: githubUrl + path,
    token: githubToken,
    timeout: 20_000,
    headers: { 'X-GitHub-Api-Version': '2022-11-28', 'User-Agent': 'ai-code-review-action' },
    body,
  });

  const { data: pr } = await github(route);
  if (!sameRevision(pr, headSha)) return { status: 'stale' };
  if (await alreadyReviewed(github, route, headSha)) return { status: 'duplicate' };

  const files = [];
  for await (const page of pages(github, `${route}/files`, 100)) {
    files.push(...page);
    if (files.length >= limits.files) break;
  }
  const diff = selectDiffs(files.slice(0, limits.files), pr.changed_files);
  const current = async () => sameRevision((await github(route)).data, headSha, pr.base.sha);
  if (!await current()) return { status: 'stale' };

  const findings = diff.selected.length
    ? await getFindings(fetchImpl, openAIKey, model, diff.selected)
    : { findings: [] };
  const result = validateFindings(findings, diff.anchors);
  const { comments } = result;
  if (!await current()) return { status: 'stale' };

  const payload = {
    commit_id: headSha,
    event: 'COMMENT',
    body: reviewBody(diff, result),
    ...(comments.length > 0 && { comments }),
  };
  let review;
  let inlineCount = comments.length;
  try {
    ({ data: review } = await github(`${route}/reviews`, payload));
  } catch (error) {
    if (!comments.length || !rejectedInlineLocation(error)) throw error;
    if (!await current()) return { status: 'stale' };
    ({ data: review } = await github(`${route}/reviews`, {
      commit_id: headSha,
      event: 'COMMENT',
      body: reviewBody(diff, result, true),
    }));
    inlineCount = 0;
  }

  return { status: 'posted', id: review.id, findings: comments.length, inlineCount, reviewedFiles: diff.selected.length };
}

async function main() {
  const event = JSON.parse(await readFile(process.env.GITHUB_EVENT_PATH, 'utf8'));
  const result = await reviewPullRequest({
    repository: process.env.GITHUB_REPOSITORY,
    number: event.number,
    headSha: event.pull_request?.head?.sha,
    githubToken: process.env.GITHUB_TOKEN,
    openAIKey: process.env.OPENAI_API_KEY,
    model: process.env.AI_REVIEW_MODEL?.trim() || defaultModel,
  });

  if (result.status === 'posted') {
    console.log(`Posted review ${result.id}. Reviewed ${result.reviewedFiles} files, with ${result.findings} findings and ${result.inlineCount} inline comments.`);
  } else if (result.status === 'duplicate') {
    console.log('This commit already has a review from this workflow.');
  } else {
    console.log('The pull request revision or state changed. Skipping this review.');
  }
}

if (import.meta.main) {
  main().catch(error => {
    console.error(`AI review failed. ${error.message}`);
    process.exitCode = 1;
  });
}
