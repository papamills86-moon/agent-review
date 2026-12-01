// The one place this package reaches into the board's shared modules. They
// live under supabase/functions/_shared/ while the hosted web app still runs on
// them, so the CLI, the skill and the Edge Functions share one copy of the
// reviewers, selection, model table, prompts and parsing. When the web app is
// retired, move those files into this package and change only these imports.

export {
  REVIEWERS,
  REVIEWER_BY_ID,
  REVIEWER_PREAMBLE,
  REVIEW_SCHEMA,
  reviewerUserContent,
  recoverReview,
  refusedReview,
  failedReview,
  COMPRESS_SYSTEM,
  VERDICT_SYSTEM,
  buildVerdictInput,
  settleVerdict,
  STRICT_VERDICTS,
  type ReviewerDef,
} from "../../../../supabase/functions/_shared/reviewers.ts";

export {
  selectBoard,
  MAX_REVIEWERS,
  NEVER_EXCLUDED,
  BOARD_CAP_IDEA,
  BOARD_CAP_CODE,
  type BoardMember,
  type BoardSelection,
  type CustomAgentInput,
} from "../../../../supabase/functions/_shared/selection.ts";

export {
  MODEL_TABLE,
  COMPRESS_THRESHOLD_CHARS,
  anthropicParams,
  type ModelEntry,
} from "../../../../supabase/functions/_shared/models.ts";

export {
  SPECIALIST_IDS,
  SPECIALIST_NAMES,
  SPECIALIST_PROMPTS,
  specialistInput,
  specialistUserContent,
  enhanceOrchestratorSystem,
  enhanceOrchestratorBudget,
  buildEnhanceOrchestratorInput,
  normalizeSpecialists,
  applySecurityGate,
  mergeUnresolvedAssumptions,
  type SpecialistId,
} from "../../../../supabase/functions/_shared/enhance.ts";

export { parseModelJson, parseObject, repairJson } from "../../../../supabase/functions/_shared/parse.ts";

export {
  SYNTH_PROMPT,
  buildUserMessage as buildSynthesisMessage,
  parseJsonObject,
  normalizeBrief,
  postProcess,
  renderPrompt,
  validate as validateSynthesisInput,
  RESERVED_SOURCES,
  type SynthesisInput,
  type CodingBrief,
  type Readiness,
} from "../../../../supabase/functions/_shared/synthesis.ts";
