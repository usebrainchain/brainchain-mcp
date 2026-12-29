// The kind of work a brief asks for, by the rules of https://usebrainchain.com/models#kinds: a template's fixed wording,
// or else a few narrow patterns over the opening of the brief. Keep in step with the site's task-kind.ts, whose counts
// brainchain_similar_tasks has to match. A brief that fits no kind, or two, is "other": a kind is never guessed.

export const TASK_KINDS = ["security-review", "research", "extraction", "code", "other"] as const;
export type TaskKind = (typeof TASK_KINDS)[number];

const OPENING_CHARS = 2_000;
const ASK_CHARS = 400;
const TITLE_CHARS = 200;

const SECURITY_REVIEW = /^#\s*Review (?:a ClawHub skill|an MCP server) release\b/;
const PULL_REQUEST_REVIEW = /^Review pull request #\d+ (?:in|to) [\w.-]+\/[\w.-]+\./;
/** The code review template until 24 November 2026. */
const DIFF_REVIEW = /^Review the diff below\b/;
const QUOTED_SOURCES = [/^-\s*answer:/m, /^-\s*claims:/m, /\bquote\b/];

const LANGUAGES = "JavaScript|TypeScript|Python|Solidity|SQL|Rust|Java|Bash|Ruby|PHP|Swift|Kotlin|C\\+\\+|C#";
const CODE_THING = new RegExp(`(?:${LANGUAGES})\\s+(?:function|regular expression|regex|query|check|contract|script|class|method|module|program|code|snippet|loop)s?\\b`);
const CODE_VERB = /\b(?:[Ww]rite|[Ff]ix|[Ii]mplement|[Dd]ebug|[Rr]efactor|corrected (?:function|version))\b/;
const INTO_DATA = /\b(?:into|as)\s+(?:a\s+|an\s+)?(?:JSON|CSV|YAML)\b|\b(?:JSON|CSV) (?:object|array) of\b/;
const MATERIAL = /\b(?:below|the following|pasted)\b|\b(?:this|these)\s+(?:[\w-]+\s+)?(?:note|invoice|itinerary|notice|email|e-mail|post|document|text|page|file|receipt|form|table|transcript|message|letter|report|record|list)s?\b/i;
const RESEARCH = /\b[Ii]nvestigat(?:e|es|ion|ing)\b|(?:^|\n)\s*Research\b|\bcite\b[^.\n]{0,40}\bsources?\b/;

export function taskKind(title: string, brief: string): TaskKind {
  const start = brief.trimStart();
  if (!start) return "other";
  if (SECURITY_REVIEW.test(start)) return "security-review";
  if (PULL_REQUEST_REVIEW.test(start) || DIFF_REVIEW.test(start)) return "code";
  const opening = start.split("```", 1)[0]!.slice(0, OPENING_CHARS);
  if (QUOTED_SOURCES.every((marker) => marker.test(opening))) return "research";

  const ask = `${title.slice(0, TITLE_CHARS)}\n${start.slice(0, ASK_CHARS)}`;
  const kinds: TaskKind[] = [];
  if (RESEARCH.test(ask)) kinds.push("research");
  if (INTO_DATA.test(ask) && MATERIAL.test(ask)) kinds.push("extraction");
  if (CODE_THING.test(ask) && CODE_VERB.test(ask)) kinds.push("code");
  return kinds.length === 1 ? kinds[0]! : "other";
}
