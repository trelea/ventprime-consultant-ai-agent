import "dotenv/config";

import { chatComplete } from "../src/lib/chat.js";
import { isValidReply } from "../src/lib/metaWebhook.js";

// Regression checks for the 2026-12-11 incident: a heavy 3-photo turn made
// qwen/qwen4-max burn all 1000 completion tokens on reasoning and return
// empty content, which was treated as success and replaced with the generic
// "Nu am înțeles" fallback.
//  1. chatComplete: empty + reasoning-budget-exhausted -> retry without
//     reasoning at 4x budget, return the retry's content.
//  2. chatComplete: normal content -> exactly one call.
//  3. chatComplete: HTTP 500 -> existing identical retry still works.
//  4. chatComplete: DeepSeek-style (reasoning ignored, finish "length"
//     even when reasoning < completion) -> escalates 1000 -> 4000 -> 8000.
//  5. chatComplete: small-budget caller (40) escalates relatively (160).
//  6. isValidReply: ASCII Romanian passes, English-to-RO fails, empty
//     fails, micro acknowledgements pass, RU/EN sanity.
// Run: npx tsx scripts/check-chat-retry.ts

let failures = 0;
function check(name: string, ok: boolean, detail?: string): void {
  console.log(`${ok ? "PASS" : "FAIL"} ${name}${detail ? ` — ${detail}` : ""}`);
  if (!ok) failures++;
}

interface StubResponse {
  status?: number;
  content?: string;
  finishReason?: string;
  completionTokens?: number;
  reasoningTokens?: number;
}

const bodies: any[] = [];

function stubResponse(r: StubResponse): Response {
  const status = r.status ?? 200;
  return {
    ok: status >= 200 && status < 300,
    status,
    json: async () => ({
      choices: [
        {
          message: { content: r.content ?? "" },
          finish_reason: r.finishReason ?? "stop",
        },
      ],
      usage: {
        prompt_tokens: 100,
        completion_tokens: r.completionTokens ?? 10,
        total_tokens: 110,
        completion_tokens_details: { reasoning_tokens: r.reasoningTokens ?? 0 },
      },
    }),
    text: async () => (status >= 400 ? "stub error" : ""),
  } as Response;
}

async function main(): Promise<void> {
  const realFetch = globalThis.fetch;
  let queue: StubResponse[] = [];
  globalThis.fetch = (async (input: any, init: any) => {
    const url = String(input);
    if (!url.includes("openrouter.ai")) return realFetch(input, init);
    bodies.push(JSON.parse(String(init.body)));
    const next = queue.shift();
    if (!next) throw new Error("stub queue exhausted");
    return stubResponse(next);
  }) as any;

  const msgs = [{ role: "user" as const, content: "Bună ziua, am 3 camere cu supape." }];

  try {
    // 1. Reasoning budget exhausted -> retry without reasoning
    bodies.length = 0;
    queue = [
      { content: "", finishReason: "length", completionTokens: 1000, reasoningTokens: 1000 },
      { content: "Am văzut fotografiile.", completionTokens: 12, reasoningTokens: 0 },
    ];
    const retried = await chatComplete(msgs);
    check(
      "empty+reasoning==completion: retries without reasoning at 4x budget and returns content",
      retried === "Am văzut fotografiile." &&
        bodies.length === 2 &&
        bodies[0]?.reasoning?.effort === "high" &&
        !("reasoning" in (bodies[1] ?? {})) &&
        bodies[1]?.max_tokens === 4000,
      `calls=${bodies.length} retryMaxTokens=${bodies[1]?.max_tokens}`,
    );

    // 2. Normal content -> single call
    bodies.length = 0;
    queue = [{ content: "Totul este în regulă.", completionTokens: 20, reasoningTokens: 5 }];
    const normal = await chatComplete(msgs);
    check(
      "normal content: returned as-is, exactly one call",
      normal === "Totul este în regulă." && bodies.length === 1,
      `calls=${bodies.length}`,
    );

    // 3. HTTP 500 -> identical retry (pre-existing behavior)
    bodies.length = 0;
    queue = [
      { status: 500 },
      { content: "După reîncercare funcționează.", completionTokens: 15, reasoningTokens: 3 },
    ];
    const afterError = await chatComplete(msgs);
    check(
      "HTTP 500: identical retry, then content returned",
      afterError === "După reîncercare funcționează." &&
        bodies.length === 2 &&
        bodies[1]?.reasoning?.effort === "high",
      `calls=${bodies.length}`,
    );

    // 4. Still empty after both escalations -> "" (caller fallback), no throw
    bodies.length = 0;
    queue = [
      { content: "", finishReason: "length", completionTokens: 1000, reasoningTokens: 1000 },
      { content: "", finishReason: "length", completionTokens: 4000, reasoningTokens: 3900 },
      { content: "", finishReason: "stop", completionTokens: 0, reasoningTokens: 0 },
    ];
    let emptyResult: string | null = null;
    let emptyThrew = false;
    try {
      emptyResult = await chatComplete(msgs);
    } catch {
      emptyThrew = true;
    }
    check(
      "still empty after escalations: returns '' without throwing (caller fallback applies)",
      !emptyThrew &&
        emptyResult === "" &&
        bodies.length === 3 &&
        bodies[1]?.max_tokens === 4000 &&
        bodies[2]?.max_tokens === 8000,
      `calls=${bodies.length} budgets=${bodies.map((b) => b?.max_tokens).join(",")} threw=${emptyThrew}`,
    );

    // 5. DeepSeek-style (observed live 2026-12-11): reasoning param ignored,
    //    finish_reason "length" even when reasoning < completion on a
    //    retry. Escalation must continue to the 8x budget, not give up.
    bodies.length = 0;
    queue = [
      { content: "", finishReason: "length", completionTokens: 1000, reasoningTokens: 1000 },
      { content: "", finishReason: "length", completionTokens: 1000, reasoningTokens: 781 },
      { content: "Înțeleg, supapele sunt deja montate.", finishReason: "stop", completionTokens: 900, reasoningTokens: 700 },
    ];
    const deepseekRetried = await chatComplete(msgs);
    check(
      "deepseek-style length-truncation: escalates to 8x budget and returns content",
      deepseekRetried === "Înțeleg, supapele sunt deja montate." &&
        bodies.length === 3 &&
        bodies.map((b) => b?.max_tokens).join(",") === "1000,4000,8000" &&
        !("reasoning" in (bodies[1] ?? {})) &&
        !("reasoning" in (bodies[2] ?? {})),
      `calls=${bodies.length} budgets=${bodies.map((b) => b?.max_tokens).join(",")}`,
    );

    // 6. Small-budget caller (decision-style): escalation is relative.
    bodies.length = 0;
    queue = [
      { content: "", finishReason: "length", completionTokens: 40, reasoningTokens: 40 },
      { content: '{"ambiguous":false}', finishReason: "stop", completionTokens: 12, reasoningTokens: 0 },
    ];
    const smallRetried = await chatComplete(msgs, {
      temperature: 0,
      max_tokens: 40,
    });
    check(
      "small-budget caller (40): retry escalates relatively to 160",
      smallRetried === '{"ambiguous":false}' &&
        bodies.length === 2 &&
        bodies[1]?.max_tokens === 160,
      `calls=${bodies.length} retryMaxTokens=${bodies[1]?.max_tokens}`,
    );
  } finally {
    globalThis.fetch = realFetch;
  }

  // 7. isValidReply language checks
  const cases: Array<[string, string, string, boolean]> = [
    // [reply, lang, label, expected]
    ["Am vazut fotografiile. Supapele sunt instalate corect, nu se vad urme de mucegai.", "ro", "ASCII Romanian (no diacritics) passes", true],
    ["Am văzut fotografiile. Supapele sunt instalate corect.", "ro", "Romanian with diacritics passes", true],
    ["I saw the photos. The valves are installed correctly and there is no mold.", "ro", "English reply to RO user fails", false],
    ["Please contact us for more details about installation.", "ro", "English+contact fails for RO", false],
    ["", "ro", "empty fails", false],
    ["clar", "ro", "micro reply 'clar' passes", true],
    ["Perfect.", "ro", "micro reply 'Perfect.' passes", true],
    ["Am inteles.", "ro", "micro reply 'Am inteles.' passes", true],
    ["Da, va suna specialistul nostru maine dimineata la telefon.", "ro", "ordinary ASCII Romanian sentence passes", true],
    ["Хорошо, понял вас. Специалист свяжется с вами.", "ru", "Russian reply passes for RU", true],
    ["I will help you with that right away.", "ru", "English reply fails for RU", false],
    ["I saw the photos and the valves look installed.", "en", "English reply passes for EN", true],
  ];
  for (const [reply, lang, label, expected] of cases) {
    const got = isValidReply(reply, lang);
    check(`isValidReply: ${label}`, got === expected, `got=${got} expected=${expected}`);
  }

  if (failures > 0) {
    console.error(`\n${failures} check(s) failed`);
    process.exit(1);
  }
  console.log("\nAll chat-retry checks passed");
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
