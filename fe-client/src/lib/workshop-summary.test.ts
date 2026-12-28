import test from "node:test";
import assert from "node:assert/strict";
import { workshopSummary } from "./workshop-summary.ts";

test("WSP-45 a workshop's line in the list reads as the words the Admin typed", () => {
  assert.equal(workshopSummary("Yin & Yang"), "Yin & Yang");
  assert.equal(workshopSummary("<p>Yin &amp; Yang</p>"), "Yin & Yang");
  assert.equal(workshopSummary("<p>Caf&eacute; &#8211; it&#x2019;s&nbsp;open</p>"), "Café – it’s open");
  assert.equal(workshopSummary("<h2>Day one</h2><p>Rest</p>"), "Day one Rest");
  assert.equal(workshopSummary("5 < 6 and 7 > 3"), "5 < 6 and 7 > 3");
  assert.equal(workshopSummary("AT&T &unknown; &#0; &#xD800;"), "AT&T &unknown; &#0; &#xD800;");
});

test("WSP-45 words that spell a tag stay words, read once and never twice", () => {
  assert.equal(workshopSummary("Say &lt;b&gt; for bold"), "Say <b> for bold");
  assert.equal(workshopSummary("Write &amp;lt; for a bracket"), "Write &lt; for a bracket");
});

test("WSP-45 the line is the first sentence, and a long one is cut", () => {
  assert.equal(workshopSummary("<p>Breathe deep. Then rest.</p>"), "Breathe deep");
  assert.equal(workshopSummary("x".repeat(200)), `${"x".repeat(157)}…`);
  assert.equal(workshopSummary(null), "");
  assert.equal(workshopSummary("<p></p>"), "");
});
