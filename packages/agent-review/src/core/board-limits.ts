// Limits the hosted function enforces, re-exported so the CLI can refuse an
// oversized idea before it spends anything.
export { MAX_PROMPT_CHARS, MAX_TOTAL_PROMPT_CHARS, MAX_REVIEWS } from "../../../../supabase/functions/_shared/synthesis.ts";
