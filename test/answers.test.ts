import { test } from "node:test";
import assert from "node:assert/strict";

// public/answers.js is plain browser JavaScript without type declarations; the
// non-literal specifier keeps tsc from looking for them.
type Answer = { key: string; value: unknown; label?: string };
const { answerFromMessage, answerText } = (await import("../public/answers.js" as string)) as {
  answerFromMessage: (data: unknown) => Answer | null;
  answerText: (key: string, answer: { value: unknown; label?: string }) => string;
};

test("answer messages carry any JSON value and an optional label", () => {
  assert.deepEqual(answerFromMessage({ type: "web-artefacts:answer", key: "order", value: ["b", "a"] }), { key: "order", value: ["b", "a"] });
  assert.deepEqual(answerFromMessage({ type: "web-artefacts:answer", key: "budget", value: 40, label: " Budget: 40 " }), { key: "budget", value: 40, label: "Budget: 40" });
  // Values pass through JSON, as the server stores them.
  assert.deepEqual(answerFromMessage({ type: "web-artefacts:answer", key: "when", value: { at: new Date(0), skip: undefined } }), { key: "when", value: { at: "1970-01-01T00:00:00.000Z" } });
  // null (or no value) takes the answer back.
  assert.deepEqual(answerFromMessage({ type: "web-artefacts:answer", key: "budget" }), { key: "budget", value: null });
});

test("invalid or oversized answer messages are ignored", () => {
  const cyclic: Record<string, unknown> = {};
  cyclic.self = cyclic;
  for (const data of [
    null,
    { type: "web-artefacts:error", message: "x" },
    { type: "web-artefacts:answer", value: 1 },
    { type: "web-artefacts:answer", key: "", value: 1 },
    { type: "web-artefacts:answer", key: "k".repeat(101), value: 1 },
    { type: "web-artefacts:answer", key: "big", value: "x".repeat(20_000) },
    { type: "web-artefacts:answer", key: "cyclic", value: cyclic },
    { type: "web-artefacts:answer", key: "n", value: 10n },
  ]) assert.equal(answerFromMessage(data), null, JSON.stringify(data, (_, v) => (typeof v === "bigint" ? "bigint" : v === cyclic ? "cyclic" : v))?.slice(0, 60));
});

test("choice messages are answers whose value is their text; without a key the text is the key", () => {
  assert.deepEqual(answerFromMessage({ type: "web-artefacts:choice", key: "draft", text: " Draft B " }), { key: "draft", value: "Draft B", label: "Draft B" });
  assert.deepEqual(answerFromMessage({ type: "web-artefacts:choice", text: "Blue" }), { key: "Blue", value: "Blue", label: "Blue" });
  assert.equal(answerFromMessage({ type: "web-artefacts:choice", key: "draft", text: "  " }), null);
  assert.equal(answerFromMessage({ type: "web-artefacts:choice", key: "draft" }), null);
});

test("the viewer shows the label, else key and a short value", () => {
  assert.equal(answerText("layout", { value: "b", label: "Layout: Draft B" }), "Layout: Draft B");
  assert.equal(answerText("layout", { value: "b" }), "layout: b");
  assert.equal(answerText("order", { value: ["b", "a"] }), 'order: ["b","a"]');
  assert.match(answerText("long", { value: ["x".repeat(100)] }), /^long: \["x{78}…$/);
});
