// ── Cloudflare Worker fetch — single point of contact for all API calls ──
import { DIAG } from './diag.js';

const WORKER = 'https://dark-recipe-12d3.bengeverdt.workers.dev';
const TIMEOUT_MS = 15000;

// ms: longer for the slow, edge-cached FEMS history routes (worker allows them 25 s upstream)
// onError(message): the worker's own reason, when it answered with one
export async function workerFetch(endpoint, label, ms = TIMEOUT_MS, onError) {
  const url = `${WORKER}${endpoint}`;
  DIAG.info(label, `GET ${url}`);
  // 15 s cap (covers the body too): on one bar of signal a request can otherwise hang for
  // minutes and hold up the whole refresh. AbortController rather than AbortSignal.timeout for older Safari.
  const ctl = new AbortController();
  const timer = setTimeout(() => ctl.abort(), ms);
  try {
    const res = await fetch(url, { signal: ctl.signal });
    // Read the body once as text (the log needs it anyway), then parse — no second stringify
    const text = await res.text();
    if (!res.ok) {
      DIAG.err(label, `Worker returned HTTP ${res.status}`, text.substring(0, 300));
      try { onError?.(JSON.parse(text).message); } catch { /* not JSON: no reason to pass on */ }
      return null;
    }
    const data = JSON.parse(text);
    if (data?.error) {
      DIAG.err(label, `Worker error: ${data.message}`, data.detail||'');
      return null;
    }
    DIAG.ok(label, `Success — ${text.length} bytes`, text.substring(0,120));
    return data;
  } catch(e) {
    if (e.name === 'AbortError') DIAG.err(label, `Request timed out — no answer from the worker in ${ms / 1000} s`, url);
    else DIAG.err(label, `Fetch failed`, e.message);
    return null;
  } finally {
    clearTimeout(timer);
  }
}
