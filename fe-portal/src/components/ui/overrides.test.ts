import test from "node:test";
import assert from "node:assert/strict";
import { createElement, type ComponentType } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { DialogFooter } from "./dialog";
import { LoadFailure } from "./load-failure";
import { Notice } from "./notice";

// A caller's class takes the place of a shared part's own of the same kind only
// while both are written for the same widths. A part that writes `mt-4 md:mt-6`
// keeps its `md:` half under a caller's `mt-0`. So what a part sets only for a
// phone says so (`max-md:`), and its plain class is the one a caller replaces.

/** The classes of one kind (`mt`, `py`) that still apply on a desktop to what a part draws first. */
function onDesktop(part: ComponentType<never>, props: object, kind: string): string[] {
  const html = renderToStaticMarkup(createElement(part as ComponentType<object>, props, "Words"));
  const classes = /class="([^"]*)"/.exec(html)?.[1].split(/\s+/) ?? [];
  return classes.filter((c) => new RegExp(`(?:^|:)-?${kind}-`).test(c) && !/^max-(?:md|sm):/.test(c));
}

test("ADM-41 on a desktop a caller's spacing takes the place of a shared part's own", () => {
  const failed = { what: "the rooms", onRetry: () => {} };
  for (const [part, props, kind, left] of [
    [DialogFooter, { className: "mt-0" }, "mt", ["mt-0"]],
    [LoadFailure, { ...failed, className: "py-16" }, "py", ["py-16"]],
    [LoadFailure, { ...failed, className: "py-4" }, "py", ["py-4"]],
    [Notice, { tone: "red", className: "px-0" }, "px", ["px-0"]],
    [Notice, { tone: "red", className: "py-1" }, "py", ["py-1"]],
    // And left alone, each has the one it always had.
    [DialogFooter, {}, "mt", ["mt-6"]],
    [LoadFailure, failed, "py", ["py-8"]],
    [Notice, { tone: "red" }, "py", ["py-3"]],
  ] as [ComponentType<never>, object, string, string[]][]) {
    assert.deepEqual(onDesktop(part, props, kind), left, `${part.name} ${JSON.stringify(props)}`);
  }
});
