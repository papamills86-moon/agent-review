// Writes a new custom reviewer from a profession title. The web app's
// generate-agent function does the same job but returns fields this package
// does not use (colors, abbreviation, group); a reviewer file here is only an
// id, a name, tags and the instructions. The result is shown to the person and
// saved only when they ask.

import { parseObject, REVIEWERS } from "./board.ts";
import { isRedactionSafe, redact } from "./redact.ts";
import type { ModelTask } from "../providers/types.ts";
import { AGENT_ID_RE, MAX_PROMPT_CHARS, RESERVED_IDS } from "../storage/agents-store.ts";

const EXAMPLES = REVIEWERS.filter((r) => r.id === "security" || r.id === "devops")
  .map((r) => JSON.stringify({ id: r.id, name: r.name, tags: r.tags, system_prompt: r.system_prompt }, null, 2))
  .join("\n\n");

export const GENERATE_SYSTEM = `You write one reviewer for a board that reviews ideas, specs and code changes before a coding agent builds them. Given a profession and why it is needed, answer with one JSON object:

- id: lowercase words joined by hyphens, 1 to 3 words (e.g. "data-engineer")
- name: the professional title, 2 to 4 words
- tags: 3 to 8 lowercase words or short phrases that appear in requests this reviewer should see. The board seats the reviewer when two of them appear in a request, so prefer concrete terms ("etl", "warehouse") over vague ones ("quality").
- system_prompt: 2 to 5 sentences. Start with the title. Name the lens: the concrete risks and gaps this discipline catches. Say what to ignore. Do not ask for an output format; the board adds that.

Do not reuse any id listed under "Existing reviewers". Answer with the JSON object only.

Examples:

${EXAMPLES}`;

export interface GeneratedReviewer {
  id: string;
  name: string;
  tags: string[];
  system_prompt: string;
}

export function generateTask(profession: string, rationale: string, existingIds: string[]): ModelTask {
  // These come straight from the command line, not through a run folder: mask them here, before the model sees them.
  const user = [
    `<profession>${redact(profession).replace(/[<>]/g, "")}</profession>`,
    rationale ? `<rationale>${redact(rationale).replace(/[<>]/g, "")}</rationale>` : "",
    `Existing reviewers: ${existingIds.join(", ")}`,
  ].filter(Boolean).join("\n");
  return { id: "generate-agent", role: "agent_generation", usageType: "generation", system: GENERATE_SYSTEM, user };
}

export function ingestGenerated(raw: string, existingIds: Iterable<string>): { ok: GeneratedReviewer } | { error: string } {
  const o = parseObject(raw);
  if (!o) return { error: "the answer was not one JSON object" };
  const taken = new Set(existingIds);
  const id = typeof o.id === "string" ? o.id.trim().toLowerCase() : "";
  if (!AGENT_ID_RE.test(id) || id.length > 48 || !isRedactionSafe(id) || !isRedactionSafe(`reviewer-${id}`)) return { error: `"${id}" is not a usable id` };
  if (taken.has(id) || RESERVED_IDS.has(id)) return { error: `"${id}" is already taken` };
  const name = typeof o.name === "string" ? o.name.trim().slice(0, 80) : "";
  if (!name) return { error: "the answer had no name" };
  const tags = Array.isArray(o.tags)
    ? [...new Set(o.tags.filter((t): t is string => typeof t === "string").map((t) => t.trim().toLowerCase()).filter((t) => t && t.length <= 40))].slice(0, 16)
    : [];
  const prompt = typeof o.system_prompt === "string" ? o.system_prompt.trim() : "";
  if (!prompt) return { error: "the answer had no system_prompt" };
  // Saved to the person's reviewers folder when they ask: what the model wrote gets the same masking as everything stored.
  return { ok: { id, name: redact(name), tags: tags.map(redact), system_prompt: redact(prompt.slice(0, MAX_PROMPT_CHARS)) } };
}
