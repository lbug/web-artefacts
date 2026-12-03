import { test } from "node:test";
import assert from "node:assert/strict";
import { askPage, checkQuestions, QuestionSchema, type Question } from "../mcp/ask.ts";

const page = (...questions: Question[]) => askPage({ title: "Decide", questions });
const count = (html: string, re: RegExp) => html.match(new RegExp(re, "g"))?.length ?? 0;

test("the page has a heading, the intro, a summary, a send button and the question data for its script", () => {
  const html = askPage({ title: "Pick <one>", intro_html: "<p>Context <b>here</b></p>", questions: [{ type: "text", id: "name", label: "Name?" }] });
  assert.match(html, /^<!doctype html>/);
  assert.match(html, /<title>Pick &lt;one&gt;<\/title>/);
  assert.match(html, /<h1>Pick &lt;one&gt;<\/h1>\n<div class="intro"><p>Context <b>here<\/b><\/p><\/div>/);
  assert.match(html, /<dl id="summary">/);
  assert.match(html, /<button type="button" id="send" class="btn primary">Send answers<\/button>/);
  assert.match(html, /web-artefacts:answer/);
  assert.match(html, /web-artefacts:send/);
  // Inline only: the raw origin's CSP allows nothing else from here.
  assert.doesNotMatch(html, /<(script|link)[^>]+(src|href)=/);
  const data = JSON.parse(html.match(/<script type="application\/json" id="ask-data">(.*?)<\/script>/)![1]);
  assert.deepEqual(data[0], { id: "name", type: "text", label: "Name?", required: false, multiple: false, set: true });
  // The inline script at least parses.
  new Function(html.match(/<script>([^]*?)<\/script>/)![1]);
});

test("choice: radio cards, checkboxes with multiple, defaults checked, previews in sandboxed srcdoc frames", () => {
  const html = page({
    type: "choice",
    id: "layout",
    label: "Which layout?",
    required: true,
    default: "b",
    options: [
      { label: "Draft A", value: "a", html: `<h1 style="color:red">A & "B"</h1><script>alert(1)</script>` },
      { label: "Draft B", value: "b", description: "Two columns", html: "<p>B</p>" },
    ],
  });
  assert.equal(count(html, /<input type="radio" name="q-layout"/), 2);
  assert.match(html, /value="b" checked>/);
  assert.doesNotMatch(html, /value="a" checked/);
  assert.match(html, /<span class="req">Required<\/span>/);
  assert.match(html, /<span class="desc">Two columns<\/span>/);
  assert.match(html, /class="options previews"/);
  // The preview is escaped into srcdoc of a frame without any sandbox permission, so its script cannot run.
  assert.match(html, /<iframe class="preview" sandbox="" srcdoc="&lt;h1 style=&quot;color:red&quot;&gt;A &amp; &quot;B&quot;&lt;\/h1&gt;&lt;script&gt;alert\(1\)&lt;\/script&gt;" title="Preview: Draft A"/);
  assert.doesNotMatch(html, /<script>alert/);
  assert.equal(count(html, /class="enlarge"/), 2);

  const multi = page({ type: "choice", id: "colors", label: "Colors", multiple: true, default: ["Red", "Blue"], options: [{ label: "Red" }, { label: "Green" }, { label: "Blue" }] });
  assert.equal(count(multi, /<input type="checkbox" name="q-colors"/), 3);
  assert.equal(count(multi, / checked>/), 2);
  assert.match(multi, /value="Green">/);
  assert.doesNotMatch(multi, /<iframe/);
});

test("rank: an ordered list of focusable items with move buttons and a keyboard hint", () => {
  const html = page({ type: "rank", id: "prio", label: "Priorities", options: [{ label: "Speed", value: "speed" }, { label: "Price" }, { label: "Looks" }] });
  assert.match(html, /<ol class="rank" aria-labelledby="q-prio-label" aria-describedby="q-prio-hint">/);
  assert.deepEqual([...html.matchAll(/<li tabindex="0" data-value="([^"]+)">/g)].map((m) => m[1]), ["speed", "Price", "Looks"]);
  assert.equal(count(html, /class="move" data-delta="-1" aria-label="Move \w+ up"/), 3);
  assert.equal(count(html, /class="move" data-delta="1" aria-label="Move \w+ down"/), 3);
  assert.match(html, /Alt\+↑/);
});

test("scale: a range input with its bounds and labels, unset without a default", () => {
  const unset = page({ type: "scale", id: "tone", label: "Tone", min: 0, max: 10, min_label: "Calm", max_label: "Loud" });
  assert.match(unset, /<div class="scale unset"><input type="range" id="q-tone-input" min="0" max="10" step="1" value="5" aria-labelledby="q-tone-label"><output for="q-tone-input">–<\/output>/);
  assert.match(unset, /<span>Calm<\/span><span>Loud<\/span>/);
  const set = page({ type: "scale", id: "budget", label: "Budget", min: 0, max: 1, step: 0.05, default: 0.4 });
  assert.match(set, /<div class="scale"><input type="range" id="q-budget-input" min="0" max="1" step="0.05" value="0.4"/);
  assert.match(set, /<span>0<\/span><span>1<\/span>/);
});

test("text: a single line or a text area, with default and placeholder escaped", () => {
  assert.match(page({ type: "text", id: "name", label: "Name", default: `"Bob"`, placeholder: "Your <name>" }),
    /<input class="text-input" type="text" maxlength="1000" value="&quot;Bob&quot;" aria-labelledby="q-name-label" placeholder="Your &lt;name&gt;">/);
  assert.match(page({ type: "text", id: "notes", label: "Notes", multiline: true, default: "</textarea><b>" }),
    /<textarea class="text-input" rows="4" maxlength="8000" aria-labelledby="q-notes-label">&lt;\/textarea&gt;&lt;b&gt;<\/textarea>/);
});

test("review: approve and reject per item, a comment field, optional previews and default decisions", () => {
  const html = page({
    type: "review",
    id: "sections",
    label: "Review the sections",
    default: { intro: "approve" },
    items: [{ id: "intro", label: "Intro" }, { id: "pricing", label: "Pricing", html: "<table></table>" }],
  });
  assert.equal(count(html, /<li class="r-item" data-item="(intro|pricing)">/), 2);
  assert.match(html, /<input type="radio" name="q-sections-intro" value="approve" checked>Approve/);
  assert.match(html, /<input type="radio" name="q-sections-intro" value="reject">Reject/);
  assert.match(html, /<input type="radio" name="q-sections-pricing" value="approve">Approve/);
  assert.equal(count(html, /placeholder="Comment \(optional\)"/), 2);
  assert.equal(count(html, /<iframe class="preview" sandbox="" srcdoc="&lt;table&gt;/), 1);
});

test("the JSON for the script cannot end its script element", () => {
  const html = page({ type: "choice", id: "x", label: "</script><script>alert(1)</script>", options: [{ label: "a" }] });
  assert.equal(count(html, /<\/script>/), 2);
  assert.match(html, /\\u003c\/script>/);
});

test("questions are checked beyond their schema", () => {
  const ok: Question[] = [{ type: "text", id: "a", label: "A" }];
  assert.equal(checkQuestions(ok), null);
  const cases: [Question[], RegExp][] = [
    [[...ok, { type: "text", id: "a", label: "B" }], /"a" is used twice/],
    [[{ type: "choice", id: "c", label: "C", options: [{ label: "x" }, { label: "y", value: "x" }] }], /unique/],
    [[{ type: "choice", id: "c", label: "C", default: "z", options: [{ label: "x" }] }], /default "z" is not an option/],
    [[{ type: "choice", id: "c", label: "C", default: ["x"], options: [{ label: "x" }] }], /needs multiple: true/],
    [[{ type: "scale", id: "s", label: "S", min: 5, max: 5 }], /min must be less than max/],
    [[{ type: "scale", id: "s", label: "S", min: 0, max: 1 , step: 2 }], /step/],
    [[{ type: "scale", id: "s", label: "S", min: 0, max: 10, default: 11 }], /between min and max/],
    [[{ type: "review", id: "r", label: "R", items: [{ id: "i", label: "I" }, { id: "i", label: "J" }] }], /item ids must be unique/],
    [[{ type: "review", id: "r", label: "R", items: [{ id: "i", label: "I" }], default: { j: "approve" } }], /unknown item "j"/],
  ];
  for (const [questions, error] of cases) assert.match(checkQuestions(questions) ?? "", error);
  // Ids end up in HTML attributes and selectors, so the schema keeps them simple.
  assert.equal(QuestionSchema.safeParse({ type: "text", id: 'a"b', label: "A" }).success, false);
  assert.equal(QuestionSchema.safeParse({ type: "dropdown", id: "a", label: "A" }).success, false);
});
