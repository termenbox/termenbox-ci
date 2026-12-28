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

const sum = (total, usage) => {
  for (const [k, v] of Object.entries(usage ?? {})) if (typeof v === 'number') total[k] = (total[k] ?? 0) + v;
  return total;
};

/**
 * One structured answer: `{ ok: true, value, usage }` or `{ ok: false, why }`. With `tools` and `run` the model's tool
 * calls are run and answered until it stops calling, for at most `maxTurns` requests. `timeoutMs` bounds each request and
 * `deadlineMs` all of them together. The history is only appended to, so earlier thinking blocks stay valid.
 */
export async function ask({ client, provider, dataClass, system, messages, schema, tools, run, effort = 'medium', maxTokens = 32000, timeoutMs = 240_000, deadlineMs = 600_000, maxTurns = 40 }) {
  if (!allowed(provider, dataClass)) return { ok: false, why: 'policy' };
  const history = [...messages];
  const end = Date.now() + deadlineMs;
  const usage = {};
  let msg;
  for (let turn = 0; turn < maxTurns; turn += 1) {
    const left = end - Date.now();
    if (left <= 0) return { ok: false, why: 'unavailable', usage };
    try {
      msg = await client.messages.stream({
        model: MODEL,
        max_tokens: maxTokens,
        cache_control: { type: 'ephemeral' },
        output_config: { effort, format: { type: 'json_schema', schema } },
        system,
        messages: [...history],
        ...(tools && run ? { tools } : {}),
      }, { signal: AbortSignal.timeout(Math.min(timeoutMs, left)) }).finalMessage(); // bounds the whole stream, retries included
    } catch (e) {
      // the error text may quote the request, so only the status leaves this function
      return { ok: false, why: e?.status === 429 ? 'rate-limit' : e?.status ? `http-${e.status}` : 'unavailable', usage };
    }
    sum(usage, msg?.usage);
    if (msg?.stop_reason !== 'tool_use' || !run) break;
    const results = msg.content.filter((b) => b.type === 'tool_use').map((b) => {
      const r = run(b.name, b.input);
      return { type: 'tool_result', tool_use_id: b.id, content: r.content || '[nothing found]', is_error: r.is_error };
    });
    history.push({ role: 'assistant', content: msg.content }, { role: 'user', content: results });
  }
  if (msg?.stop_reason !== 'end_turn') return { ok: false, why: `stop-${msg?.stop_reason ?? 'none'}`, usage };
  let text;
  try {
    text = msg.content.filter((b) => b.type === 'text').map((b) => b.text).join('');
    return { ok: true, value: JSON.parse(text), usage };
  } catch {
    return { ok: false, why: 'bad-json', usage, text };
  }
}
