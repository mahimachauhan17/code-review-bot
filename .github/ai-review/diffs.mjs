export const limits = {
  files: 300,
  patchBytes: 24_000,
  inputBytes: 64_000,
  comments: 8,
};

const ignoredFile = /(?:^|\/)(?:package-lock\.json|npm-shrinkwrap\.json|pnpm-lock\.yaml|yarn\.lock|bun\.lockb?|Cargo\.lock|Gemfile\.lock|poetry\.lock|uv\.lock|composer\.lock|go\.sum)$|\.min\.(?:js|css)$|\.map$/;

function collectAnchors(patch, expectedAdded, expectedDeleted) {
  const right = new Set();
  const left = new Set();
  let hunk;

  for (const line of patch.split(/\r?\n/)) {
    const header = /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/.exec(line);
    if (header) {
      if (hunk && (hunk.oldRemaining !== 0 || hunk.newRemaining !== 0)) return;
      hunk = {
        oldLine: Number(header[1]),
        oldRemaining: Number(header[2] ?? 1),
        newLine: Number(header[3]),
        newRemaining: Number(header[4] ?? 1),
      };
      continue;
    }
    if (line === '\\ No newline at end of file' || line === '') continue;
    if (!hunk) return;

    switch (line[0]) {
      case '+':
        right.add(hunk.newLine++);
        hunk.newRemaining--;
        break;
      case '-':
        left.add(hunk.oldLine++);
        hunk.oldRemaining--;
        break;
      case ' ':
        hunk.oldLine++;
        hunk.newLine++;
        hunk.oldRemaining--;
        hunk.newRemaining--;
        break;
      default:
        return;
    }
    if (hunk.oldRemaining < 0 || hunk.newRemaining < 0) return;
  }

  if (!hunk || hunk.oldRemaining !== 0 || hunk.newRemaining !== 0) return;
  if (right.size !== expectedAdded || left.size !== expectedDeleted) return;
  if (right.size + left.size === 0) return;
  return { RIGHT: right, LEFT: left };
}

export function selectDiffs(files, changedFiles) {
  const selected = [];
  const anchors = new Map();
  const omitted = { filtered: 0, unavailable: 0, budget: 0, unlisted: Math.max(0, changedFiles - files.length) };
  let inputBytes = Buffer.byteLength('{"files":[]}');

  for (const file of files) {
    if (ignoredFile.test(file.filename)) {
      omitted.filtered++;
      continue;
    }
    if (typeof file.patch !== 'string') {
      omitted.unavailable++;
      continue;
    }
    if (Buffer.byteLength(file.patch) > limits.patchBytes) {
      omitted.budget++;
      continue;
    }

    const fileAnchors = collectAnchors(file.patch, file.additions, file.deletions);
    if (!fileAnchors) {
      omitted.unavailable++;
      continue;
    }

    const entry = {
      path: file.filename,
      previous_path: file.previous_filename,
      patch: file.patch,
    };
    const entryBytes = Buffer.byteLength(JSON.stringify(entry)) + Number(selected.length > 0);
    if (inputBytes + entryBytes > limits.inputBytes) {
      omitted.budget++;
      continue;
    }

    selected.push(entry);
    anchors.set(entry.path, fileAnchors);
    inputBytes += entryBytes;
  }

  return { selected, anchors, changedFiles, omitted };
}
