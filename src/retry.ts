// Retry Gemini calls on temporary errors (rate limit or overloaded model).
export async function withRetry<T>(call: () => Promise<T>, tries = 5): Promise<T> {
  for (let i = 1; ; i++) {
    try {
      return await call();
    } catch (err: any) {
      if ((err?.status !== 429 && err?.status !== 503) || i >= tries) throw err;
      const waitMs = err.status === 429 ? 60_000 : 5000 * 2 ** (i - 1);
      console.log(`  Gemini ${err.status}, retrying in ${waitMs / 1000}s...`);
      await new Promise((r) => setTimeout(r, waitMs));
    }
  }
}
