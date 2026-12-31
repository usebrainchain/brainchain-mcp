import { describe, expect, it } from "vitest";

import { MAX_PART_NAME, MAX_PARTS, partsIn, partsProblem, partsReport, readParts } from "./brief-parts.js";

const block = (...names: string[]) => `Review the release.\n\n\`\`\`parts\n${names.join("\n")}\n\`\`\`\n`;
const PARTS = ["Checklist", "Sign-off note"];
const missing = (result: string, parts = PARTS) => partsReport(parts, result).missing;

describe("the parts a brief lists", () => {
  it("reads one block, trimmed, blank lines left out", () => {
    expect(partsIn(block("Checklist", "", "  Sign-off note  "))).toEqual(PARTS);
    expect(partsIn(block(...PARTS).replaceAll("\n", "\r\n"))).toEqual(PARTS);
    expect(partsIn("Review the release. The parts: checklist, note.")).toBeUndefined();
    expect(partsIn("```parts list\na\nb\n```")).toBeUndefined();
  });

  it("says why a list cannot be used, and reads no parts from it", () => {
    const cases: [string, RegExp][] = [
      [block("Checklist"), /2 to 20 names; this one has 1/],
      [block(...Array.from({ length: MAX_PARTS + 1 }, (_, i) => `Part ${i}`)), /this one has 21/],
      [block("Checklist", "checklist:"), /"checklist:" is listed twice/],
      [block("Sign off", "sign_off"), /listed twice/],
      [block("Checklist", "x".repeat(MAX_PART_NAME + 1)), /at most 80 characters/],
      [block("Checklist", "**"), /has no name/],
      [block("Checklist", "a `b`"), /no backticks/],
      [block("Checklist", "a\u202eb"), /plain text/],
      ["```parts\nChecklist\nNote", /not closed/],
      [block("a", "b") + block("c", "d"), /one parts block at most/],
    ];
    for (const [brief, why] of cases) {
      expect(readParts(brief)).toEqual({ problem: expect.stringMatching(why) });
      expect(partsIn(brief)).toBeUndefined();
    }
    expect(partsProblem(Array.from({ length: MAX_PARTS }, (_, i) => `Part ${i}`))).toBeUndefined();
    expect(partsProblem(["Checklist", "x".repeat(MAX_PART_NAME)])).toBeUndefined();
  });
});

describe("the parts a result has", () => {
  it("names what arrived and what did not, in the brief's order", () => {
    expect(partsReport(["C", "A", "B"], "# B\nyes\n\n# C\nyes")).toEqual({ arrived: ["C", "B"], missing: ["A"] });
    expect(partsReport(PARTS, "## Checklist\n- tests pass\n\n## Sign-off note\nApproved.")).toEqual({ arrived: PARTS, missing: [] });
    expect(partsReport(PARTS, "")).toEqual({ arrived: [], missing: PARTS });
  });

  it("takes a heading in the ways a model writes one", () => {
    for (const heading of ["# checklist", "###### Checklist", "## **Checklist**", "## Checklist:", "## Checklist ##", "## 1. Checklist", "## 2) Checklist", "  ## Checklist", "## `Checklist`"]) {
      expect(missing(`${heading}\ndone`), heading).toEqual(["Sign-off note"]);
    }
    expect(missing("## Sign_off note\r\nyes\r\n")).toEqual(["Checklist"]);
    expect(missing("## 1. Intro\nyes", ["1. Intro", "Intro"])).toEqual(["Intro"]);
  });

  it("does not take a mention, a longer heading or a heading in code for a part", () => {
    expect(missing("The checklist and the sign-off note are attached.")).toEqual(PARTS);
    expect(missing("## Checklist and note\ndone")).toEqual(PARTS);
    expect(missing("#Checklist\ndone")).toEqual(PARTS);
    expect(missing("```python\n# Checklist\nprint(1)\n```")).toEqual(PARTS);
    expect(missing("~~~\n```\n# Checklist\nx\n~~~")).toEqual(PARTS);
    expect(missing("````\n```\n# Checklist\nx\n````\n# Sign-off note\nyes")).toEqual(["Checklist"]);
  });

  it("does not count a part with nothing in it", () => {
    expect(missing("## Checklist\n\n## Sign-off note\nyes")).toEqual(["Checklist"]);
    expect(missing("## Checklist\n---\n- \n\n## Other\ntext\n## Sign-off note\nyes")).toEqual(["Checklist"]);
    expect(missing("# Checklist\n## Sign-off note\nyes")).toEqual(["Checklist"]);
    expect(missing("## Checklist\n```\n```\n## Sign-off note\nyes")).toEqual(["Checklist"]);
  });

  it("counts what stands under a part's subheadings and in its code, and either of two sections of one name", () => {
    expect(missing("# Checklist\n### Tests\nall pass\n# Sign-off note\n```\nok\n```")).toEqual([]);
    expect(missing("# Checklist\n\n# Notes\nx\n# Checklist\ndone\n# Sign-off note\n✅")).toEqual([]);
  });

  it("reads the fields of a result that is one JSON object", () => {
    expect(missing('{"checklist": ["tests"], "sign_off_note": "ok"}')).toEqual([]);
    expect(missing('```json\n{"Checklist": 0, "Sign-off note": false}\n```')).toEqual([]);
    for (const empty of ["null", '""', '"  "', "[]", "{}"]) expect(missing(`{"Checklist": ${empty}, "Sign-off note": 1}`), empty).toEqual(["Checklist"]);
    expect(missing('{"review": {"Checklist": 1, "Sign-off note": 1}}')).toEqual(PARTS);
    expect(missing('[{"Checklist": 1}]')).toEqual(PARTS);
    expect(missing('["a", "b"]', ["0", "1"])).toEqual(["0", "1"]);
  });

  it("reads a result put whole in one Markdown fence, with fences of its own", () => {
    expect(missing("```markdown\n# Checklist\n```sh\nmake\n```\n# Sign-off note\nyes\n```")).toEqual([]);
    expect(missing("\uFEFF# Checklist\nyes\n# Sign-off note\nyes")).toEqual([]);
  });

  it("stays quick on the longest result a worker can deliver", () => {
    const started = performance.now();
    for (const unit of ["#", "# ", "*", " ", "```\n", "# a\n", "-", "\r", "# Checklist #"]) partsReport(PARTS, unit.repeat(Math.ceil(100_000 / unit.length)));
    readParts("```parts\n".repeat(3_500));
    expect(performance.now() - started).toBeLessThan(2_000);
  });
});
