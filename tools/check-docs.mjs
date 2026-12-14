/** Offline checks for the repository's Markdown conventions. Never execute example commands. */
import { execFileSync, spawnSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { posix as path } from 'node:path';
import { referenceNames } from './doc-inventory.ts';

const read = (file) => readFileSync(file, 'utf8');
const files = new Set(
  execFileSync('git', ['ls-files', '-z'], { encoding: 'utf8' }).split('\0').filter(Boolean),
);
const docs = new Map();
const problems = [];
let examples = 0;
let links = 0;
let anchors = 0;

for (const file of files) {
  if (!file.endsWith('.md')) continue;
  const headings = new Set();
  // Preserve line numbers, ignoring headings and links inside fenced code.
  const prose = read(file).replace(
    /^([ \t]*)```(\w*)[ \t]*\n([\s\S]*?)^\1```[ \t]*$/gm,
    (block, indent, lang, code, index, source) => {
      if (lang === 'bash' || lang === 'sh') {
        examples++;
        const input = code
          .split('\n')
          .map((line) => (line.startsWith(indent) ? line.slice(indent.length) : line))
          .join('\n');
        const check = spawnSync('bash', ['-n'], { input, encoding: 'utf8' });
        if (check.status !== 0) {
          const line = source.slice(0, index).split('\n').length;
          problems.push(file + ':' + line + ' ' + (check.error?.message ?? check.stderr));
        }
      }
      return block.replace(/[^\n]/g, '');
    },
  );
  for (const [, title] of prose.matchAll(/^#{1,6}\s+(.+)$/gm)) {
    const base = title
      .trim()
      .toLowerCase()
      .replace(/[^\p{L}\p{M}\p{N}_ -]/gu, '')
      .replaceAll(' ', '-');
    let slug = base;
    for (let n = 1; headings.has(slug); n++) slug = base + '-' + n;
    headings.add(slug);
  }
  docs.set(file, { prose, headings });
}

for (const [file, { prose }] of docs) {
  for (const [i, line] of prose.split('\n').entries()) {
    for (const [, link] of line.replace(/`[^`]*`/g, '').matchAll(/\]\(([^)\s]+)\)/g)) {
      if (/^([a-z]+:|\/\/)/i.test(link)) continue;
      links++;
      const [target, hash] = link.split('#').map(decodeURIComponent);
      const dest = target ? path.join(path.dirname(file), target) : file;
      const where = file + ':' + (i + 1) + ' → ' + link;
      if (!files.has(dest) || !existsSync(dest)) problems.push('Missing file: ' + where);
      else if (hash && dest.endsWith('.md')) {
        anchors++;
        if (!docs.get(dest).headings.has(hash)) problems.push('Missing heading: ' + where);
      }
    }
  }
}

function inventory(manual, column, source, pattern) {
  const names = new Set([...source.matchAll(pattern)].map((m) => m[1]));
  if (!names.size) throw new Error('No names extracted with ' + pattern);
  const { prose } = docs.get(manual);
  const listed = referenceNames(prose, column);
  for (const name of names) {
    if (!listed.has(name)) problems.push(manual + ' tables are missing ' + name);
  }
  return names.size;
}

const config = 'docs/config.md';
const api = inventory(config, '变量', read('apps/api/src/config.ts'), /^ +([A-Z][A-Z0-9_]+):/gm);
const idp = inventory(
  config,
  '变量',
  read('tools/dev-idp/src/config.ts'),
  /\b(DEV_IDP_[A-Z_]+)\b/g,
);
const compose = inventory(config, '变量', read('deploy/compose.yaml'), /\$\{([A-Z][A-Z0-9_]+)/g);
const sql = [...files]
  .filter((file) => /^apps\/api\/migrations\/[^/]+\.sql$/.test(file))
  .map(read)
  .join('\n');
const tables = inventory('docs/architecture.md', '表', sql, /CREATE TABLE "(\w+)"/gi);
const jobs = inventory(
  'docs/operations.md',
  '任务',
  ['worker/jobs.ts', 'worker/runner.ts', 'modules/system/service.ts']
    .map((file) => read('apps/api/src/' + file))
    .join('\n'),
  /(?:\bname: |HEARTBEAT_JOB = |recordRun\(this\.ctx\.db, )'([a-z-]+)'/g,
);

if (problems.length) {
  console.error(problems.join('\n'));
  process.exitCode = 1;
} else {
  console.log(
    [
      docs.size + ' documents',
      links + ' local links (' + anchors + ' anchors)',
      examples + ' shell examples',
      api + ' API variables',
      idp + ' IdP variables',
      compose + ' Compose variables',
      tables + ' tables',
      jobs + ' worker jobs',
    ].join(', '),
  );
}
