import { EnvHttpProxyAgent, setGlobalDispatcher } from 'undici';

if (process.env.HTTP_PROXY || process.env.HTTPS_PROXY) {
  setGlobalDispatcher(new EnvHttpProxyAgent());
}


// Enforced outside the generated code: any non-2xx response is a tool error.
const realFetch = globalThis.fetch;
globalThis.fetch = async (...args) => {
  const res = await realFetch(...args);
  if (!res.ok) {
    const body = (await res.text().catch(() => '')).slice(0, 300);
    throw new Error(`HTTP ${res.status}: ${body}`);
  }
  return res;
};
