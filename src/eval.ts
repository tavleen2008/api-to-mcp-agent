import 'dotenv/config';
// src/eval.ts
import { writeFile } from 'node:fs/promises';
import { generateMcpServer } from './codegen.js';
import { runWithRepair } from './repair.js';

const APIS = [
  { name: 'Frankfurter (Currency)', url: 'https://api.frankfurter.app/openapi.json' },
  { name: 'Petstore v3', url: 'https://petstore3.swagger.io/api/v3/openapi.json' },
  { name: 'httpbin', url: 'https://httpbin.org/spec.json' },
  { name: 'DummyJSON', url: 'https://dummyjson.com/openapi.json' },
  { name: 'Swagger Petstore v2', url: 'https://petstore.swagger.io/v2/swagger.json' },
];

interface EvalRow {
  name: string;
  url: string;
  passed: boolean;
  attempts: number;
  toolsTotal: number;
  toolsPassed: number;
  durationSec: number;
  error?: string;
}

async function runEval() {
  const rows: EvalRow[] = [];

  for (const api of APIS) {
    console.log(`\n========================================`);
    console.log(`Evaluating: ${api.name}`);
    console.log(`========================================`);

    const start = Date.now();
    try {
      await generateMcpServer(api.url);
      const outcome = await runWithRepair(3, api.url);
      const results = outcome?.results ?? [];
      const toolsPassed = results.filter((r) => r.ok).length;

      rows.push({
        name: api.name,
        url: api.url,
        passed: Boolean(outcome?.passed),
        attempts: outcome?.attempts ?? 0,
        toolsTotal: results.length,
        toolsPassed,
        durationSec: Number(((Date.now() - start) / 1000).toFixed(1)),
      });
    } catch (err: any) {
      rows.push({
        name: api.name,
        url: api.url,
        passed: false,
        attempts: 0,
        toolsTotal: 0,
        toolsPassed: 0,
        durationSec: Number(((Date.now() - start) / 1000).toFixed(1)),
        error: err.message || String(err),
      });
      console.error(`  ❌ Pipeline error on ${api.name}:`, err.message || err);
    }
  }

  // Summary metrics
  const firstTry = rows.filter((r) => r.passed && r.attempts === 1).length;
  const totalPassed = rows.filter((r) => r.passed).length;

  console.log(`\n📊 BENCHMARK SUMMARY (${rows.length} APIs)`);
  console.table(
    rows.map((r) => ({
      API: r.name,
      Passed: r.passed ? '✅' : '❌',
      Attempts: r.attempts,
      Tools: `${r.toolsPassed}/${r.toolsTotal}`,
      Time: `${r.durationSec}s`,
    }))
  );
  console.log(`First-try pass rate : ${firstTry}/${rows.length} (${Math.round((firstTry / rows.length) * 100)}%)`);
  console.log(`Post-repair pass    : ${totalPassed}/${rows.length} (${Math.round((totalPassed / rows.length) * 100)}%)`);

  await writeFile('./eval_results.json', JSON.stringify(rows, null, 2), 'utf-8');
  console.log('Saved full report to ./eval_results.json');
}

runEval().catch(console.error);