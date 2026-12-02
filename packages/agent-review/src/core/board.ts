// The one place the rest of this package reaches into the board modules
// (src/board/): reviewers, selection, model table, prompts and parsing. They
// were written to be portable (no Node, network or npm imports; the caller
// makes the model call), and they stay that way: change what the board does
// there, and import it from here.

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
} from "../board/reviewers.ts";

export {
  selectBoard,
  closeReviewers,
  MAX_REVIEWERS,
  NEVER_EXCLUDED,
  BOARD_CAP_IDEA,
  BOARD_CAP_CODE,
  type BoardMember,
  type BoardSelection,
  type CustomAgentInput,
} from "../board/selection.ts";

export {
  MODEL_TABLE,
  COMPRESS_THRESHOLD_CHARS,
  anthropicParams,
  type ModelEntry,
} from "../board/models.ts";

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
} from "../board/enhance.ts";

export {
  TIERS,
  REVIEW_TIERS,
  TIER_CHOICES,
  DEFAULT_TIER,
  isReviewTier,
  isTierChoice,
  tierCaps,
  pickTier,
  type ReviewTier,
  type TierChoice,
  type TierDef,
  type TierPick,
} from "../board/tiers.ts";

export { parseModelJson, parseObject, repairJson } from "../board/parse.ts";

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
} from "../board/synthesis.ts";

export {
  IDEATION_PROMPT,
  IDEATION_HEADER,
  buildIdeationMessage,
  normalizeIdeation,
  postProcessIdeation,
  renderIdeation,
  nextRoundRequest,
  rereadReport,
  type IdeationReport,
} from "../board/ideation.ts";
