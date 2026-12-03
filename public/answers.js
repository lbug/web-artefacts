// Answers that pages send to the viewer, which go out with the user's next comment:
//   parent.postMessage({ type: "web-artefacts:answer", key: "layout", value: "b", label: "Layout: Draft B" }, "*")
// `value` is any JSON value; null takes the answer back. The older
//   parent.postMessage({ type: "web-artefacts:choice", key: "draft", text: "Draft B" }, "*")
// is an answer whose value is its text; without a key, the text is the key.
// The server applies the same limits (src/app.ts).

export const MAX_ANSWERS = 50;
const MAX_KEY = 100;
const MAX_JSON = 10_000;
const MAX_LABEL = 2000;

/** { key, value, label? } for an answer or choice message, null for anything else or invalid. value null removes the answer. */
export function answerFromMessage(data) {
  if (data?.type === "web-artefacts:choice") {
    if (typeof data.text !== "string" || !data.text.trim()) return null;
    const text = data.text.trim().slice(0, MAX_LABEL);
    const key = typeof data.key === "string" && data.key ? data.key : text;
    return { key: key.slice(0, MAX_KEY), value: text, label: text };
  }
  if (data?.type !== "web-artefacts:answer") return null;
  if (typeof data.key !== "string" || !data.key || data.key.length > MAX_KEY) return null;
  let json;
  try {
    json = JSON.stringify(data.value ?? null);
  } catch {
    return null; // e.g. cyclic or BigInt
  }
  if (json === undefined || json.length > MAX_JSON) return null;
  const label = typeof data.label === "string" && data.label.trim() ? data.label.trim().slice(0, MAX_LABEL) : undefined;
  return { key: data.key, value: JSON.parse(json), ...(label ? { label } : {}) };
}

/** What the viewer shows for an answer: its label, else key and value. */
export function answerText(key, answer) {
  if (answer.label) return answer.label;
  const json = JSON.stringify(answer.value);
  return `${key}: ${typeof answer.value === "string" ? answer.value : json.length > 80 ? `${json.slice(0, 80)}…` : json}`;
}
