import { performance } from "node:perf_hooks";

const DEFAULT_ENDPOINT = "https://api.stepfun.com/v1/chat/completions";

export function shouldPassThroughTranslation(text, targetLanguage) {
  if (!text?.trim()) {
    return false;
  }
  if (/chinese|中文|简体/iu.test(targetLanguage)) {
    return /\p{Script=Han}/u.test(text) && !/[A-Za-z]/u.test(text);
  }
  return false;
}

export async function translateText({
  apiKey,
  text,
  sourceLanguage = "Chinese",
  targetLanguage = "English",
  model = "stepaudio-2.5-chat",
  endpoint = DEFAULT_ENDPOINT,
  timeoutMs = 20_000,
  onDelta,
  context,
  previousTranslation,
  stabilize = false,
}) {
  if (!apiKey) {
    throw new Error("STEPFUN_API_KEY is required");
  }
  if (!text?.trim()) {
    throw new Error("Translation text is required");
  }

  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), timeoutMs);
  const startedAt = performance.now();
  let responseStartedAt = null;
  let firstTokenAt = null;
  let translation = "";
  let usage = null;

  try {
    const response = await fetch(endpoint, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${apiKey}`,
        "Content-Type": "application/json",
        Accept: "text/event-stream",
      },
      body: JSON.stringify({
        model,
        stream: true,
        temperature: 0.1,
        max_tokens: Math.min(512, Math.max(128, text.length * 3)),
        ...(model === "step-3.5-flash-2603"
          ? { reasoning_effort: "low" }
          : {}),
        messages: buildMessages({
          text,
          sourceLanguage,
          targetLanguage,
          context,
          previousTranslation,
          stabilize,
        }),
      }),
      signal: controller.signal,
    });
    responseStartedAt = performance.now();
    if (!response.ok) {
      throw new Error(
        `StepFun translation failed: ${response.status} ${await response.text()}`,
      );
    }
    if (!response.body) {
      throw new Error("StepFun translation response did not include a stream body");
    }

    const reader = response.body.getReader();
    const decoder = new TextDecoder();
    let pending = "";
    let done = false;
    while (!done) {
      const chunk = await reader.read();
      done = chunk.done;
      pending += decoder.decode(chunk.value ?? new Uint8Array(), { stream: !done });
      const lines = pending.split(/\r?\n/);
      pending = lines.pop() ?? "";
      for (const line of lines) {
        if (!line.startsWith("data:")) {
          continue;
        }
        const payload = line.slice(5).trim();
        if (!payload || payload === "[DONE]") {
          continue;
        }
        const event = JSON.parse(payload);
        usage = event.usage ?? usage;
        const delta = event.choices?.[0]?.delta?.content;
        if (!delta) {
          continue;
        }
        if (firstTokenAt === null) {
          firstTokenAt = performance.now();
        }
        translation += delta;
        onDelta?.({ delta, translation });
      }
    }

    const completedAt = performance.now();
    if (!translation.trim()) {
      throw new Error(
        "StepFun translation completed without content; use a low-reasoning model or raise max_tokens",
      );
    }
    return {
      model,
      sourceLanguage,
      targetLanguage,
      sourceText: text,
      translation: translation.trim(),
      responseHeadersMs: round(responseStartedAt - startedAt),
      firstTokenMs:
        firstTokenAt === null ? null : round(firstTokenAt - startedAt),
      totalMs: round(completedAt - startedAt),
      usage,
    };
  } catch (error) {
    if (error?.name === "AbortError") {
      throw new Error(`StepFun translation timed out after ${timeoutMs}ms`);
    }
    throw error;
  } finally {
    clearTimeout(timeout);
  }
}

function buildMessages({
  text,
  sourceLanguage,
  targetLanguage,
  context,
  previousTranslation,
  stabilize,
}) {
  const chineseTarget = /chinese|中文|简体/iu.test(targetLanguage);
  const system = [
    `Translate ${sourceLanguage} subtitles to concise, natural ${targetLanguage}.`,
    "Output translation only; no brackets, labels, notes, or stage directions.",
  ];
  if (chineseTarget) {
    system.push(
      "The entire response must be a Simplified Chinese translation.",
      "Never echo, paraphrase, or leave the source in English except for proper names, numbers, or untranslatable tokens.",
    );
  }
  if (stabilize) {
    system.push(
      "The current subtitle may end mid-clause; do not invent an ending.",
      "If the previous translation is still compatible, preserve its unchanged prefix verbatim to reduce visible rewriting.",
    );
  }

  const directive = chineseTarget
    ? `请把下面的${sourceLanguage}直播字幕翻译成简体中文。只输出简体中文译文，不要复述英文原文。`
    : `Translate the following ${sourceLanguage} live subtitle into ${targetLanguage}.`;
  if (!context?.trim() && !previousTranslation?.trim()) {
    return [
      { role: "system", content: system.join(" ") },
      {
        role: "user",
        content: `${directive}\n\n<SOURCE_SUBTITLE>\n${text}\n</SOURCE_SUBTITLE>`,
      },
    ];
  }

  const sections = [directive];
  if (context?.trim()) {
    sections.push(`CONTEXT ONLY, DO NOT TRANSLATE:\n${context.trim()}`);
  }
  if (previousTranslation?.trim()) {
    sections.push(`PREVIOUS TRANSLATION:\n${previousTranslation.trim()}`);
  }
  sections.push(`CURRENT SUBTITLE TO TRANSLATE:\n${text.trim()}`);
  return [
    { role: "system", content: system.join(" ") },
    { role: "user", content: sections.join("\n\n") },
  ];
}

function round(value) {
  return Math.round(value * 10) / 10;
}
