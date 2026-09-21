/**
 * Secret scan over every file git could commit (tracked + untracked, not ignored).
 * Prints only "file:line  rule" — never the matched value. Exit code 1 on findings.
 *
 *   npm run secrets:scan
 *
 * Also verifies that `.env` (if present) is ignored and that no ignored-but-staged file sneaks in.
 */
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';

interface Rule {
  name: string;
  re: RegExp;
  /** Return true when the match is a known, deliberate fake (tests/docs). */
  allow?: (match: string, line: string, file: string) => boolean;
}

const FAKE_MARKERS = /test|fake|not-real|example|placeholder|dummy|xxxx|<[^>]+>|\.\.\./i;
const isTestFile = (f: string) => f.startsWith('tests/');

const RULES: Rule[] = [
  {
    name: 'meta-user-token (EAA…/IGAA…)',
    re: /(?<![A-Za-z0-9_-])(?:EAA[A-Za-z0-9]{30,}|IG[A-Z]{2}[A-Za-z0-9_-]{60,})(?![A-Za-z0-9_-])/g,
  },
  { name: 'private-key-block', re: /-----BEGIN (?:RSA |EC |OPENSSH |DSA |PGP )?PRIVATE KEY-----/g },
  { name: 'aws-style-access-key', re: /\b(?:AKIA|ASIA)[0-9A-Z]{16}\b/g },
  { name: 'github-token', re: /\bgh[pousr]_[A-Za-z0-9]{30,}\b/g },
  { name: 'slack-token', re: /\bxox[baprs]-[A-Za-z0-9-]{10,}\b/g },
  {
    name: 'mongodb-uri-with-password',
    re: /mongodb(?:\+srv)?:\/\/[^:\s/@]+:[^@\s]+@/g,
    allow: (m) => /<password>|<user>|USER:PASSWORD/i.test(m),
  },
  {
    name: 'hex-secret (32/64 hex chars)',
    re: /(?<![A-Za-z0-9])[0-9a-f]{32}(?:[0-9a-f]{32})?(?![A-Za-z0-9])/g,
    allow: (_m, line, file) =>
      isTestFile(file) || /sha256|sha512|integrity|hash|digest/i.test(line),
  },
  {
    name: 'secret-assignment',
    re: /\b(?:[A-Z0-9_]*(?:SECRET|TOKEN|PASSWORD|ACCESS_KEY|API_KEY|ENCRYPTION_KEY))\s*[=:]\s*["']?([^\s"'#,;)]{16,})/g,
    allow: (m, _line, file) =>
      isTestFile(file) ||
      FAKE_MARKERS.test(m) ||
      /process\.env|config\.|\$\{|\(|opts\.|\.slice/.test(m),
  },
];

const SKIP = [/^package-lock\.json$/, /\.(png|jpe?g|gif|mp4|mov|ico|woff2?|ttf)$/i];

function git(args: string[]): string {
  return execFileSync('git', args, { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 });
}

const files = git(['ls-files', '--cached', '--others', '--exclude-standard', '-z'])
  .split('\0')
  .filter(Boolean)
  .filter((f) => !SKIP.some((re) => re.test(f)) && fs.existsSync(f) && fs.statSync(f).isFile());

let findings = 0;
for (const file of files) {
  const text = fs.readFileSync(file, 'utf8');
  if (text.includes('\u0000')) continue; // binary
  text.split('\n').forEach((line, i) => {
    for (const rule of RULES) {
      for (const m of line.matchAll(rule.re)) {
        if (rule.allow?.(m[0], line, file)) continue;
        findings++;
        console.log(`${file}:${i + 1}  ${rule.name}`);
      }
    }
  });
}

// .env must never be committable.
for (const f of ['.env', '.env.local', '.env.production']) {
  const ignored = (() => {
    try {
      git(['check-ignore', '-q', f]);
      return true;
    } catch {
      return false;
    }
  })();
  if (!ignored) {
    findings++;
    console.log(`${f}  NOT git-ignored`);
  }
}
const trackedEnv = git(['ls-files', '--cached', '.env', '.env.*'])
  .trim()
  .split('\n')
  .filter((f) => f && f !== '.env.example');
for (const f of trackedEnv) {
  findings++;
  console.log(`${f}  is TRACKED by git — remove with: git rm --cached ${f}`);
}

console.log(
  `\nScanned ${files.length} committable files: ${findings ? `${findings} finding(s)` : 'no secrets found'}.`,
);
process.exit(findings ? 1 : 0);
