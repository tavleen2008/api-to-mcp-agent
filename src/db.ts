import 'dotenv/config';
import { Pool } from 'pg';

export const pool = new Pool({
  connectionString:
    process.env.DATABASE_URL ??
    'postgresql://postgres:postgres@localhost:5432/mcp_logs',
});

// Rough pricing per 1M tokens for flash-lite class models
const INPUT_COST_PER_1M = 0.075;
const OUTPUT_COST_PER_1M = 0.30;

export function estimateCostUsd(inputTokens = 0, outputTokens = 0): number {
  return (
    (inputTokens / 1_000_000) * INPUT_COST_PER_1M +
    (outputTokens / 1_000_000) * OUTPUT_COST_PER_1M
  );
}

export async function initDb() {
  await pool.query(`
    CREATE TABLE IF NOT EXISTS pipeline_runs (
      id SERIAL PRIMARY KEY,
      spec_url TEXT NOT NULL,
      step TEXT NOT NULL,
      status TEXT NOT NULL,
      attempt INT DEFAULT 1,
      duration_ms INT NOT NULL,
      input_tokens INT DEFAULT 0,
      output_tokens INT DEFAULT 0,
      cost_usd NUMERIC(10, 6) DEFAULT 0,
      error_msg TEXT,
      created_at TIMESTAMPTZ DEFAULT NOW()
    );
  `);
}

export interface StepLog {
  specUrl: string;
  step: 'ingest' | 'codegen' | 'docker_test' | 'repair';
  status: 'ok' | 'fail';
  attempt?: number;
  durationMs: number;
  inputTokens?: number;
  outputTokens?: number;
  errorMsg?: string;
}

export async function logStep(entry: StepLog) {
  const inTok = entry.inputTokens ?? 0;
  const outTok = entry.outputTokens ?? 0;
  const costUsd = estimateCostUsd(inTok, outTok);

  await pool.query(
    `INSERT INTO pipeline_runs
      (spec_url, step, status, attempt, duration_ms, input_tokens, output_tokens, cost_usd, error_msg)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)`,
    [
      entry.specUrl,
      entry.step,
      entry.status,
      entry.attempt ?? 1,
      Math.round(entry.durationMs),
      inTok,
      outTok,
      costUsd,
      entry.errorMsg ?? null,
    ]
  );
}