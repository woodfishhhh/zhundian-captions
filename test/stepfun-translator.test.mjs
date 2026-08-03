import assert from "node:assert/strict";
import { createServer } from "node:http";
import test from "node:test";
import {
  shouldPassThroughTranslation,
  translateText,
} from "../src/stepfun-translator.mjs";

test("parses StepFun-compatible streaming translation chunks", async (context) => {
  const server = createServer((request, response) => {
    assert.equal(request.headers.authorization, "Bearer test-key");
    response.writeHead(200, { "Content-Type": "text/event-stream" });
    response.write(
      `data: ${JSON.stringify({ choices: [{ delta: { content: "Hello" } }] })}\n\n`,
    );
    setTimeout(() => {
      response.write(
        `data: ${JSON.stringify({
          choices: [{ delta: { content: " world" } }],
          usage: { prompt_tokens: 3, completion_tokens: 2, total_tokens: 5 },
        })}\n\n`,
      );
      response.end("data: [DONE]\n\n");
    }, 10);
  });
  await new Promise((resolvePromise) => server.listen(0, "127.0.0.1", resolvePromise));
  context.after(() => new Promise((resolvePromise) => server.close(resolvePromise)));

  const address = server.address();
  const deltas = [];
  const result = await translateText({
    apiKey: "test-key",
    text: "test text",
    endpoint: `http://127.0.0.1:${address.port}`,
    onDelta: ({ translation }) => deltas.push(translation),
  });

  assert.equal(result.translation, "Hello world");
  assert.deepEqual(deltas, ["Hello", "Hello world"]);
  assert.equal(result.usage.total_tokens, 5);
  assert.ok(result.firstTokenMs >= 0);
  assert.ok(result.totalMs >= result.firstTokenMs);
});

test("sends context and prefix-preservation guidance for evolving subtitles", async (context) => {
  let requestBody;
  const server = createServer(async (request, response) => {
    requestBody = JSON.parse(await readBody(request));
    response.writeHead(200, { "Content-Type": "text/event-stream" });
    response.end(
      `data: ${JSON.stringify({ choices: [{ delta: { content: "Keep going" } }] })}\n\ndata: [DONE]\n\n`,
    );
  });
  await listen(server);
  context.after(() => new Promise((resolvePromise) => server.close(resolvePromise)));

  await translateText({
    apiKey: "test-key",
    text: "继续往前",
    context: "他们正在介绍游戏。",
    previousTranslation: "Keep",
    stabilize: true,
    endpoint: `http://127.0.0.1:${server.address().port}`,
  });

  assert.match(requestBody.messages[0].content, /preserve its unchanged prefix/);
  assert.match(requestBody.messages[1].content, /CONTEXT ONLY/);
  assert.match(requestBody.messages[1].content, /PREVIOUS TRANSLATION/);
  assert.match(requestBody.messages[1].content, /CURRENT SUBTITLE/);
});

test("forces a Simplified Chinese target in both system and user messages", async (context) => {
  let requestBody;
  const server = createServer(async (request, response) => {
    requestBody = JSON.parse(await readBody(request));
    response.writeHead(200, { "Content-Type": "text/event-stream" });
    response.end(
      `data: ${JSON.stringify({ choices: [{ delta: { content: "我们走吧。" } }] })}\n\ndata: [DONE]\n\n`,
    );
  });
  await listen(server);
  context.after(() => new Promise((resolvePromise) => server.close(resolvePromise)));

  await translateText({
    apiKey: "test-key",
    text: "Let's move.",
    sourceLanguage: "English",
    targetLanguage: "Chinese",
    endpoint: `http://127.0.0.1:${server.address().port}`,
  });

  assert.match(requestBody.messages[0].content, /Simplified Chinese/);
  assert.match(requestBody.messages[1].content, /只输出简体中文译文/);
  assert.match(requestBody.messages[1].content, /Let's move/);
});

test("passes through text that is already entirely in the target script", () => {
  assert.equal(shouldPassThroughTranslation("哦，摸一下马。", "Simplified Chinese"), true);
  assert.equal(shouldPassThroughTranslation("iPhone 很好。", "Simplified Chinese"), false);
  assert.equal(shouldPassThroughTranslation("Let's move.", "Simplified Chinese"), false);
});

async function readBody(request) {
  const chunks = [];
  for await (const chunk of request) {
    chunks.push(chunk);
  }
  return Buffer.concat(chunks).toString("utf8");
}

function listen(server) {
  return new Promise((resolvePromise) =>
    server.listen(0, "127.0.0.1", resolvePromise),
  );
}
