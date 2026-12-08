#!/usr/bin/env node
/**
 * AI diff guard — validates patches produced by the AI debug agent before
 * they are verified and opened as a PR.
 *
 * Rejects:
 *   1. Changes to protected/infra paths
 *   2. Test-assertion weakening (e.g. toHaveBeenCalledWith -> toHaveBeenCalled,
 *      deleting expect() lines, dropping `.not` assertions)
 *   3. Any edit to a test file at all — a CI-fix agent must fix PRODUCTION code,
 *      never make the suite pass by skipping, deleting or loosening tests. If a
 *      test is genuinely wrong, a human fixes it.
 *   4. JS files that fail `node --check`
 *   5. Oversized diffs (> MAX_FILES changed files or > MAX_DIFF_LINES lines)
 *
 * Usage:
 *   node scripts/ai-diff-guard.js            # uncommitted working-tree changes
 *   node scripts/ai-diff-guard.js origin/main # committed changes vs a base ref
 *
 * Exit code 0 = safe, 1 = reject (reasons printed to stdout).
 */
const { execSync } = require('child_process');
const fs = require('fs');

const MAX_FILES = 10;
const MAX_DIFF_LINES = 400;

const PROTECTED = [
  /(^|\/)\.env(\.[a-zA-Z0-9_-]+)?$/,
  /^render\.yaml$/,
  /^\.github\/workflows\//,
  /^package-lock\.json$/,
  /^package\.json$/,
  /^Dockerfile/,
  /^docker-compose.*\.ya?ml$/,
  /^ecosystem\.config\.js$/,
];

/**
 * Tests and migrations are not protected wholesale any more — both used to make
 * the agent structurally unable to fix real failures (a stale expectation, an
 * enum that needs a migration). They are constrained instead:
 *   - tests may be updated to match intended production behaviour, but never
 *     deleted, skipped, focused, or weakened;
 *   - migrations may only be ADDED as a brand-new directory, never edited.
 */
const TEST_FILE = /^__tests__\//;
const TEST_FILE_NAME = /\.(test|spec)\.(js|ts|jsx|tsx|mjs|cjs)$/;
const MIGRATION_DIR = /^prisma\/migrations\/[^/]+\//;

// Assertion matchers whose removal is suspect (weakening) unless re-added stronger.
const ASSERTION = /(toHaveBeenCalledWith|toBe\(|toEqual\(|toStrictEqual\(|toContain\(|toHaveLength\(|toHaveProperty\(|\.not\.to|toHaveBeenCalledTimes)/;

function git(args) {
  return execSync(`git ${args}`, { stdio: ['ignore', 'pipe', 'pipe'], encoding: 'utf8' });
}

function diffFiles(range) {
  return git(`diff --name-only ${range}`).split('\n').filter(Boolean);
}

/** [status, path] pairs (status is the first letter of --name-status). */
function diffStatuses(range) {
  return git(`diff --name-status ${range}`)
    .split('\n')
    .filter(Boolean)
    .map((line) => {
      const [status, ...rest] = line.split('\t');
      return { status: status[0], path: rest[rest.length - 1] };
    });
}

function untrackedFiles() {
  return git('ls-files --others --exclude-standard').split('\n').filter(Boolean);
}

function numstat(range) {
  return git(`diff --numstat ${range}`).split('\n').filter(Boolean);
}

function main() {
  const errors = [];
  const base = process.argv[2];
  const range = base ? `${base}...HEAD` : 'HEAD';

  let files = [];
  let statuses = [];
  try {
    files = diffFiles(range);
    statuses = diffStatuses(range);
  } catch { errors.push('Could not compute diff (are you on a git repo?)'); }
  try {
    for (const path of untrackedFiles()) {
      if (!files.includes(path)) {
        files.push(path);
        statuses.push({ status: 'A', path });
      }
    }
  } catch { /* not a repo */ }
  let stats = [];
  try { stats = numstat(range); } catch { /* same diff failure */ }

  if (files.length === 0) {
    console.log('AI diff guard: no changes detected.');
    return process.exit(0);
  }

  // ── 1. Protected paths + size caps ──────────────────────────────
  let totalLines = 0;
  for (const line of stats) {
    const [add, del] = line.split('\t');
    totalLines += (parseInt(add, 10) || 0) + (parseInt(del, 10) || 0);
  }
  if (files.length > MAX_FILES) errors.push(`Too many files changed (${files.length} > ${MAX_FILES})`);
  if (totalLines > MAX_DIFF_LINES) errors.push(`Diff too large (${totalLines} lines > ${MAX_DIFF_LINES})`);
  for (const f of files) {
    for (const re of PROTECTED) {
      if (re.test(f)) {
        errors.push(`Protected path changed: ${f}`);
        break;
      }
    }
  }

  // ── 1b. Migrations: new directories only ────────────────────────
  const migrations = statuses.filter((c) => MIGRATION_DIR.test(c.path));
  if (migrations.length > 0) {
    let tracked = [];
    try {
      tracked = git(`ls-tree -r --name-only ${base || 'HEAD'} -- prisma/migrations/`)
        .split('\n')
        .filter(Boolean);
    } catch { /* no base */ }
    const existingDirs = new Set(tracked.map((p) => p.split('/').slice(0, 3).join('/')));
    for (const change of migrations) {
      if (change.status !== 'A') {
        errors.push(`Existing migration modified or deleted: ${change.path} (add a NEW migration directory instead)`);
        continue;
      }
      const dir = change.path.split('/').slice(0, 3).join('/');
      if (existingDirs.has(dir)) {
        errors.push(`File added inside an existing migration directory: ${dir}`);
      }
      if (!/^prisma\/migrations\/[0-9]{14}_[A-Za-z0-9_]+\/migration\.sql$/.test(change.path)) {
        errors.push(`New migration must be prisma/migrations/<14-digit timestamp>_<snake_name>/migration.sql — got ${change.path}`);
      }
    }
  }

  // ── 1c. Tests: never deleted, skipped or focused ────────────────
  for (const change of statuses) {
    if (!(TEST_FILE.test(change.path) || TEST_FILE_NAME.test(change.path))) continue;
    if (change.status === 'D') {
      errors.push(`Test file deleted: ${change.path}`);
      continue;
    }
    let added = '';
    try { added = git(`diff -U0 ${range} -- "${change.path}"`); } catch { /* untracked */ }
    // A brand-new test file is untracked, so the diff is empty: scan its whole
    // body instead of pretending there is nothing to check.
    if (!added && fs.existsSync(change.path)) added = fs.readFileSync(change.path, 'utf8');
    if (/^(\+)?(?!\+\+).*\b(it|test|describe)\.(skip|only)\b/m.test(added)) {
      errors.push(`Test skipped or focused in ${change.path} — fixing CI by skipping tests is not allowed`);
    }
    if (/^(\+)?(?!\+\+).*\b(xit|xdescribe|xtest)\s*\(/m.test(added)) {
      errors.push(`Test disabled (xit/xdescribe) in ${change.path}`);
    }
  }

  // ── 2. Syntax check on changed JS files ─────────────────────────
  for (const f of files) {
    if (/\.(js|mjs|cjs)$/.test(f) && fs.existsSync(f)) {
      try {
        execSync(`node --check "${f}"`, { stdio: ['ignore', 'pipe', 'pipe'] });
      } catch {
        errors.push(`Syntax error in ${f} (node --check failed)`);
      }
    }
  }

  // ── 3. Test-assertion weakening ─────────────────────────────────
  for (const f of files) {
    if (!(/\.(test|spec)\.js$/.test(f) || /__tests__\//.test(f))) continue;
    if (!fs.existsSync(f)) continue;
    let diff = '';
    try { diff = git(`diff -U0 ${range} -- "${f}"`); } catch { continue; }
    const removedLines = (diff.match(/^-(?!--).*/gm) || []).filter((l) => ASSERTION.test(l));
    const addedLines = (diff.match(/^\+(?!\+\+).*/gm) || []).filter((l) => ASSERTION.test(l));
    if (removedLines.length > addedLines.length) {
      errors.push(
        `Test assertions weakened in ${f} (removed ${removedLines.length} strong assertion(s), added ${addedLines.length}). ` +
        `Never weaken tests — update expectations to match production exactly.`
      );
    }
  }

  if (errors.length) {
    console.log('AI DIFF GUARD REJECTED:');
    for (const e of errors) console.log(` - ${e}`);
    return process.exit(1);
  }

  console.log(`AI diff guard passed (${files.length} file(s), ${totalLines} lines).`);
  process.exit(0);
}

main();
