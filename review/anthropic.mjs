// The one provider adapter: the official SDK, behind a data policy and a daily cap of reviews. The SDK does
// the retries and the timeout. Every failure is a named result, never a finding list, so it cannot read as a pass.
// The client is passed in; `createClient` makes the real one in the job that has the SDK and the key.

export const MODEL = 'claude-sonnet-5-6';
export const DAILY_CAP = 20;
const DAY = 86_400_000;
const POLICIES = ['private-ok', 'public-only', 'forbidden'];

export async function createClient({ timeoutMs = 240_000, maxRetries = 2 } = {}) {
  const { default: Anthropic } = await import('@anthropic-ai/sdk');
  return new Anthropic({ timeout: timeoutMs, maxRetries });
}

/** A provider with no dated policy is refused; `dataClass` is `private` or `public`. */
export function allowed(provider, dataClass) {
  if (!provider || !POLICIES.includes(provider.policy) || !/^\d{4}-\d{2}-\d{2}$/.test(provider.termsRead ?? '') || !provider.source) return false;
  return dataClass === 'public' ? provider.policy !== 'forbidden' : dataClass === 'private' && provider.policy === 'private-ok';
}

/** `starts` is the stored list of review start times (ms) in the private repo; an unreadable one refuses. */
export function startReview(starts, now, cap = DAILY_CAP) {
  if (!Number.isFinite(now) || !Array.isArray(starts) || starts.some((t) => !Number.isFinite(t))) return { state: 'refused', starts };
  const recent = starts.filter((t) => t > now - DAY);
  return recent.length >= cap ? { state: 'capped', starts: recent } : { state: 'start', starts: [...recent, now] };
}

/** One structured call: `{ ok: true, value, usage }` or `{ ok: false, why }`. */
export async function ask({ client, provider, dataClass, system, messages, schema, effort = 'medium', maxTokens = 32000, timeoutMs = 240_000 }) {
  if (!allowed(provider, dataClass)) return { ok: false, why: 'policy' };
  let msg;
  try {
    msg = await client.messages.stream({
      model: MODEL,
      max_tokens: maxTokens,
      cache_control: { type: 'ephemeral' },
      output_config: { effort, format: { type: 'json_schema', schema } },
      system,
      messages,
    }, { signal: AbortSignal.timeout(timeoutMs) }).finalMessage(); // bounds the whole stream, retries included
  } catch (e) {
    // the error text may quote the request, so only the status leaves this function
    return { ok: false, why: e?.status === 429 ? 'rate-limit' : e?.status ? `http-${e.status}` : 'unavailable' };
  }
  const usage = msg?.usage;
  if (msg?.stop_reason !== 'end_turn') return { ok: false, why: `stop-${msg?.stop_reason ?? 'none'}`, usage };
  try {
    return { ok: true, value: JSON.parse(msg.content.filter((b) => b.type === 'text').map((b) => b.text).join('')), usage };
  } catch {
    return { ok: false, why: 'bad-json', usage };
  }
}
