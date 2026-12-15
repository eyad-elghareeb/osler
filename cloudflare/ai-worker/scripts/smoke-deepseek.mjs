// Live DeepSeek smoke test. Not run in CI: it spends money.
//
//   DEEPSEEK_API_KEY=sk-... node scripts/smoke-deepseek.mjs
//
// It sends the exact request shape the worker sends (same endpoint, same body
// fields, same stream_options) and prints the usage numbers DeepSeek reports.
// What it proves: the key works, the model id is accepted, and a streamed call
// reports usage on its last chunk. What it does not prove: that the deployed
// worker is wired to it. For that, run the curl in the README against the
// worker once it is deployed.
//
// HONESTY NOTE, 15 Dec 2026: the DeepSeek path in this repo is code-complete
// and has never made a real call, because there is no DeepSeek key on this
// instance. The recorded-stream test in cloudflare/worker/src/__tests__ proves
// the request shape, the headers and the usage parsing; only this script can
// prove that DeepSeek accepts the key, the model id and include_usage.

const key = process.env.DEEPSEEK_API_KEY;
if (!key) {
  console.error("DEEPSEEK_API_KEY is not set. This script makes a real, billed call; pass the key explicitly.");
  process.exit(2);
}

const model = process.env.DEEPSEEK_MODEL || "deepseek-flash";
const res = await fetch("https://api.deepseek.com/chat/completions", {
  method: "POST",
  headers: { "content-type": "application/json", authorization: `Bearer ${key}` },
  body: JSON.stringify({
    model,
    messages: [{ role: "user", content: "Reply with the single word: ok" }],
    max_tokens: 16,
    stream: true,
    stream_options: { include_usage: true },
  }),
});

if (!res.ok) {
  console.error(`DeepSeek answered ${res.status}: ${(await res.text()).slice(0, 400)}`);
  process.exit(1);
}

const reader = res.body.getReader();
const decoder = new TextDecoder();
let text = "";
let usage = null;
for (;;) {
  const { done, value } = await reader.read();
  if (done) break;
  const chunk = decoder.decode(value, { stream: true });
  text += chunk;
  for (const line of chunk.split("\n")) {
    if (!line.startsWith("data:")) continue;
    const data = line.slice(5).trim();
    if (!data || data === "[DONE]") continue;
    try {
      const parsed = JSON.parse(data);
      if (parsed.usage) usage = parsed.usage;
    } catch {
      // A partial frame; the next read completes it.
    }
  }
}

if (!usage) {
  console.error("No usage chunk arrived. stream_options.include_usage is not being honoured.");
  console.error(text.slice(0, 800));
  process.exit(1);
}

console.log("model:", model);
console.log("usage:", JSON.stringify(usage));
console.log("OK: DeepSeek streamed, and reported usage on the final chunk.");
