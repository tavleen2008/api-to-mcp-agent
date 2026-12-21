// src/lint.ts
import { readFile } from 'node:fs/promises';

interface LintIssue {
  line: number;
  rule: string;
  snippet: string;
}

const LINT_RULES: { name: string; pattern: RegExp }[] = [
  { name: 'cli-instruction', pattern: /run\s+`[^`]+`|\bterminal\b|\bcli\b/i },
  { name: 'browser-action', pattern: /(open|visit)\s+https?:\/\/|\blogin\s+in\s+browser\b/i },
  { name: 'vague-wait', pattern: /try\s+again\s+later|slow\s+down|wait\s+before\s+retrying/i },
  { name: 'docs-redirect', pattern: /see\s+(internal\s+)?docs|wiki|contact\s+(admin|support|developer)/i },
];

async function main() {
  const file = process.argv[2] ?? 'workspace/server.ts';
  const content = await readFile(file, 'utf-8');
  const lines = content.split('\n');
  const issues: LintIssue[] = [];

  lines.forEach((line, idx) => {
    for (const rule of LINT_RULES) {
      if (rule.pattern.test(line)) {
        issues.push({ line: idx + 1, rule: rule.name, snippet: line.trim().slice(0, 90) });
      }
    }
  });

  if (issues.length === 0) {
    console.log(`✅ ${file}: No developer-centric MCP error traps found.`);
    return;
  }

  console.log(`⚠️  ${file}: Found ${issues.length} agent-hostile error pattern(s):`);
  console.table(issues);
  process.exitCode = 1;
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});

