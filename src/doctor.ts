import 'dotenv/config';
import { GoogleGenAI } from '@google/genai';

const ai = new GoogleGenAI({ apiKey: process.env.GEMINI_API_KEY! });

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

async function generateWithRetry(
  params: Parameters<typeof ai.models.generateContent>[0],
  retries = 4
) {
  for (let i = 0; i < retries; i++) {
    try {
      await sleep(4500); // stay under 15 RPM Free Tier limit
      return await ai.models.generateContent(params);
    } catch (err: any) {
      const status = err?.status;
      if ((status !== 503 && status !== 429) || i === retries - 1) throw err;
      const waitMs = status === 429 ? 60_000 : 2000 * Math.pow(2, i);
      console.log(`  ⏳ [Doctor] Gemini ${status}, retrying in ${waitMs / 1000}s...`);
      await sleep(waitMs);
    }
  }
  throw new Error('Unreachable');
}

export type DoctorMode = 'raw' | 'strip' | 'doctor';

const HUMAN_STEP_PATTERNS: RegExp[] = [
  /run\s+`[^`]+`\s+in\s+your\s+terminal[^.]*\.?/gi,
  /run\s+[a-z0-9_-]+\s+login[^.]*\.?/gi,
  /(check|see)\s+(internal\s+)?docs(\s+wiki)?[^.]*\.?/gi,
  /(open|visit)\s+https?:\/\/\S+[^.]*\.?/gi,
  /slow\s+down\s+and\s+try\s+again\s+later\.?/gi,
  /try\s+again\s+later\.?/gi,
  /contact\s+(a\s+)?(developer|admin|support)[^.]*\.?/gi,
];

/** Paper's zero-LLM baseline: strips misleading human-centric instructions (0ms, $0). */
export function stripHumanInstructions(rawError: string): string {
  let cleaned = rawError;
  for (const re of HUMAN_STEP_PATTERNS) {
    cleaned = cleaned.replace(re, '').trim();
  }
  return cleaned.replace(/\s{2,}/g, ' ').trim() || rawError;
}

/** Optional server-specific rules for undocumented enums/formats the schema omits. */
export const KNOWN_SERVER_RULES: Record<string, string> = {
  export_analytics_report:
    'Use quarter format "YYYY-Q#" (e.g., "2026-Q4") and format="ndjson".',
};

export interface ToolSummary {
  name: string;
  description?: string;
  inputSchema?: unknown;
}

export interface DiagnosisResult {
  isError: boolean;
  rawText: string;
  diagnosedText: string;
  rewritten: boolean;
  latencyMs: number;
  inputTokens: number;
  outputTokens: number;
}

/**
 * Checks if a tool response looks like an error (MCP isError flag OR common HTTP/API failure text).
 */
export function looksLikeError(result: any): boolean {
  if (result?.isError) return true;
  const text = extractText(result).toLowerCase();
  return (
    /\b(http\s+[45]\d\d|status\s*[:=]?\s*[45]\d\d)\b/.test(text) ||
    text.includes('unauthorized') ||
    text.includes('token expired') ||
    text.includes('rate limit') ||
    text.includes('too many requests') ||
    text.includes('not found') ||
    text.includes('invalid argument') ||
    text.includes('missing required')
  );
}

export function extractText(result: any): string {
  if (!result?.content) return JSON.stringify(result);
  if (typeof result.content === 'string') return result.content;
  if (Array.isArray(result.content)) {
    return result.content
      .map((part: any) => (typeof part.text === 'string' ? part.text : JSON.stringify(part)))
      .join('\n');
  }
  return JSON.stringify(result.content);
}

/**
 * Uses Gemini + the server's available tools to rewrite a developer-facing error
 * into a concise, actionable recovery instruction for a chat-based AI agent (no terminal access).
 */
export async function diagnoseError(
  failedTool: string,
  failedArgs: Record<string, unknown>,
  rawError: string,
  availableTools: ToolSummary[]
): Promise<{
  hint: string;
  latencyMs: number;
  inputTokens: number;
  outputTokens: number;
}> {
  const start = Date.now();
  const toolCatalog = availableTools.map((t) => ({
    name: t.name,
    description: t.description ?? '',
    inputSchema: t.inputSchema ?? {},
  }));

  const ruleHint = KNOWN_SERVER_RULES[failedTool]
    ? `\n- Known server rule for ${failedTool}: ${KNOWN_SERVER_RULES[failedTool]}`
    : '';

  const prompt = `You are "MCP Error Doctor", a middleware proxy between a chat-based AI agent (which has NO terminal/shell access) and an MCP server.

A tool call just failed:
- Failed tool: ${failedTool}
- Arguments passed: ${JSON.stringify(failedArgs)}
- Raw error message: ${rawError}${ruleHint}

Available MCP tools on this server:
${JSON.stringify(toolCatalog, null, 2)}

Rewrite this error into a SHORT, concrete, agent-actionable recovery message (max 3 sentences):
1. Briefly state what went wrong.
2. NEVER tell the agent to run terminal/CLI commands or contact a developer.
3. Explicitly name the exact MCP tool(s) and example parameters the agent should call next to recover (e.g. fetch valid IDs first, refresh auth with a specific tool, retry after fixing a param, or backoff and retry the same tool).

Return ONLY the rewritten recovery message text.`;

  const response = await generateWithRetry({
    model: 'gemini-3.5-flash-lite',
    contents: prompt,
  });

  const hint = response.text?.trim() || rawError;
  return {
    hint,
    latencyMs: Date.now() - start,
    inputTokens: response.usageMetadata?.promptTokenCount ?? 0,
    outputTokens: response.usageMetadata?.candidatesTokenCount ?? 0,
  };
}

/**
 * Drop-in wrapper around client.callTool() that intercepts errors and rewrites them
 * with actionable recovery hints when Error Doctor is enabled.
 */
export async function callToolWithDoctor(
  client: any,
  toolName: string,
  args: Record<string, unknown>,
  availableTools: ToolSummary[],
  mode: DoctorMode = 'doctor'
): Promise<DiagnosisResult> {
  const result = await client.callTool({ name: toolName, arguments: args });
  const rawText = extractText(result);
  const isError = looksLikeError(result);

  if (!isError || mode === 'raw') {
    return {
      isError,
      rawText,
      diagnosedText: rawText,
      rewritten: false,
      latencyMs: 0,
      inputTokens: 0,
      outputTokens: 0,
    };
  }

  if (mode === 'strip') {
    return {
      isError: true,
      rawText,
      diagnosedText: stripHumanInstructions(rawText),
      rewritten: true,
      latencyMs: 0,
      inputTokens: 0,
      outputTokens: 0,
    };
  }

  const diagnosis = await diagnoseError(toolName, args, rawText, availableTools);
  return {
    isError: true,
    rawText,
    diagnosedText: `[MCP Error Doctor]\n${diagnosis.hint}\n\n(Original error: ${rawText})`,
    rewritten: true,
    latencyMs: diagnosis.latencyMs,
    inputTokens: diagnosis.inputTokens,
    outputTokens: diagnosis.outputTokens,
  };
}