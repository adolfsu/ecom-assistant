// Inspect exactly the staged files, or a supplied Git revision, without printing private values.
import { execFileSync } from 'node:child_process';

const args = process.argv.slice(2);
if (args.length && (args.length !== 2 || args[0] !== '--ref' || args[1].startsWith('-'))) {
  throw new Error('Usage: node tools/check-publication.mjs [--ref REVISION]');
}
const revision = args[1];
const git = params => execFileSync('git', params, { maxBuffer: 32 * 1024 * 1024 });
const files = git(revision ? ['ls-tree', '-rz', '--name-only', revision] : ['ls-files', '-z'])
  .toString('utf8').split('\0').filter(Boolean);
const forbiddenPath = /(^|\/)(?:\.agents?|\.claude|\.codex|\.gemini|node_modules|tests|backups|artifacts|coverage|dist|build)(?:\/|$)|(?:^|\/)\.env(?:\.|$)|\.(?:xlsx?|csv|tsv|db|sqlite3?|zip|7z|crx|pem|key|log|bak|tmp|patch|pdb|map)$/i;
const patterns = {
  credential: /-----BEGIN [A-Z ]*PRIVATE KEY-----|gh[pousr]_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,}|AKIA[A-Z0-9]{16}|sk-[A-Za-z0-9]{24,}|(?:api[_-]?key|access[_-]?token|password|authorization)\s*[:=]\s*['"][^'"\s]{10,}['"]/i,
  privatePath: /[A-Z]:[\\/](?:Users|AI)[\\/]|\/Users\/|\/home\//i,
};
let failures = 0;
for (const file of files) {
  const report = reason => { console.error(file + ': ' + reason); failures++; };
  if (forbiddenPath.test(file)) report('private data or generated artifact path');
  const data = git(['show', revision ? revision + ':' + file : ':' + file]);
  if (data.includes(0)) { report('binary file requires manual inspection'); continue; }
  const text = data.toString('utf8');
  for (const [name, regex] of Object.entries(patterns)) if (regex.test(text)) report(name);
  const emails = text.match(/[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}/gi) || [];
  if (emails.some(email => !/@users\.noreply\.(?:github\.com|cnb\.cool)$/i.test(email) && !/@example\.(?:com|org|net)$/i.test(email))) report('non-anonymous email');
}
console.log('Publication audit: ' + files.length + ' files, ' + failures + ' findings.');
process.exitCode = failures ? 1 : 0;
