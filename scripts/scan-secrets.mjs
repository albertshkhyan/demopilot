// Scan every file git would commit (tracked + untracked-not-ignored) for credential
// patterns and sensitive file names. Uses the same patterns as runtime log redaction.
// Requires a build: `pnpm build`.
import { execFileSync } from 'node:child_process';
import { readFileSync, statSync } from 'node:fs';
import { findSecrets } from '../packages/logger/dist/index.js';

const SENSITIVE_NAME =
  /(^|\/)(\.env(\.(?!example$)[\w.-]+)?|id_(rsa|dsa|ecdsa|ed25519)|[^/]+\.(pem|key|p12|pfx))$/;
const files = execFileSync(
  'git',
  ['ls-files', '--cached', '--others', '--exclude-standard', '-z'],
  { encoding: 'utf8' },
)
  .split('\0')
  .filter(Boolean);

let problems = 0;
for (const file of files) {
  if (SENSITIVE_NAME.test(file)) {
    console.error(`sensitive file name: ${file}`);
    problems++;
    continue;
  }
  let stat;
  try {
    stat = statSync(file);
  } catch {
    continue; // deleted in the working tree
  }
  if (!stat.isFile() || stat.size > 2 * 1024 * 1024) continue;
  const text = readFileSync(file, 'utf8');
  for (const finding of findSecrets(text)) {
    const line = text.slice(0, finding.index).split('\n').length;
    console.error(`possible ${finding.name}: ${file}:${line}`);
    problems++;
  }
}
if (problems > 0) {
  console.error(
    `\n${problems} potential secret(s) found. Nothing should be committed until resolved.`,
  );
  process.exit(1);
}
console.log(`Scanned ${files.length} files: no secrets or sensitive files found.`);
