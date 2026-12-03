import { test } from "node:test";
import assert from "node:assert/strict";

// public/diff.js is plain browser JavaScript without type declarations; the
// non-literal specifier keeps tsc from looking for them.
type Op = { op: "=" | "-" | "+"; text: string; a?: number; b?: number };
const { diffLines } = (await import("../public/diff.js" as string)) as { diffLines: (oldText: string, newText: string) => Op[] };

const lines = (n: number, prefix: string) => Array.from({ length: n }, (_, i) => `${prefix}${i}`).join("\n");
const summary = (ops: Op[]) => ops.map((o) => `${o.op}${o.text}`);

test("diffLines: identical texts are all unchanged, with both line numbers", () => {
  const ops = diffLines("a\nb\nc", "a\nb\nc");
  assert.deepEqual(ops, [
    { op: "=", text: "a", a: 1, b: 1 },
    { op: "=", text: "b", a: 2, b: 2 },
    { op: "=", text: "c", a: 3, b: 3 },
  ]);
});

test("diffLines: an inserted line has only a new line number", () => {
  const ops = diffLines("a\nc", "a\nb\nc");
  assert.deepEqual(ops, [
    { op: "=", text: "a", a: 1, b: 1 },
    { op: "+", text: "b", b: 2 },
    { op: "=", text: "c", a: 2, b: 3 },
  ]);
});

test("diffLines: a deleted line has only an old line number", () => {
  const ops = diffLines("a\nb\nc", "a\nc");
  assert.deepEqual(ops, [
    { op: "=", text: "a", a: 1, b: 1 },
    { op: "-", text: "b", a: 2 },
    { op: "=", text: "c", a: 3, b: 2 },
  ]);
});

test("diffLines: a replaced line is a deletion and an insertion", () => {
  assert.deepEqual(summary(diffLines("a\nb\nc", "a\nx\nc")), ["=a", "-b", "+x", "=c"]);
});

test("diffLines: changes in the middle of a longer text keep the lines around them", () => {
  const ops = diffLines("h1\nh2\nold1\nmid\nold2\nf1\nf2", "h1\nh2\nmid\nnew\nf1\nf2");
  assert.deepEqual(summary(ops), ["=h1", "=h2", "-old1", "=mid", "-old2", "+new", "=f1", "=f2"]);
});

// One shared line between n different lines before and after it, on both sides:
// a real diff keeps the shared line, at an edit distance of 4n.
const aroundShared = (n: number, prefix: string) => `${lines(n, `${prefix}a`)}\nshared\n${lines(n, `${prefix}b`)}`;

test("diffLines: texts too different to diff cheaply become a full replacement", () => {
  // Edit distance 4 * 800 = 3200, above the cutoff of 3000.
  const ops = diffLines(aroundShared(800, "old"), aroundShared(800, "new"));
  assert.equal(ops.length, 2 * 1601);
  assert.ok(ops.slice(0, 1601).every((o, i) => o.op === "-" && o.a === i + 1 && o.b === undefined));
  assert.ok(ops.slice(1601).every((o, i) => o.op === "+" && o.b === i + 1 && o.a === undefined));
  assert.equal(ops[800].text, "shared");
});

test("diffLines: just below the cutoff, the shared line is kept", () => {
  // Edit distance 4 * 700 = 2800.
  const ops = diffLines(aroundShared(700, "old"), aroundShared(700, "new"));
  assert.deepEqual(ops.filter((o) => o.op === "="), [{ op: "=", text: "shared", a: 701, b: 701 }]);
});

test("diffLines: below the cutoff, large texts still get a real diff", () => {
  const a = lines(2000, "line");
  const b = a.replace("line1000\n", "changed\n");
  assert.deepEqual(summary(diffLines(a, b).filter((o) => o.op !== "=")), ["-line1000", "+changed"]);
});
