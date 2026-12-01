// ─── Shared primitives ──────────────────────────────────────────────────────

export type ReviewerStatus = 'auto-selected' | 'manually-added' | 'manually-removed';

export interface CounselMember {
  id: string;
  name: string;
  expertiseTags: string[];
  confidenceScore: number;
  selectionReason: string;
  status: ReviewerStatus;
  selectionTimestamp: string;
  isDefaultOn: boolean;
  isCustom?: boolean;
}

export interface AuditEntry {
  timestamp: string;
  action: 'auto-selected' | 'manually-added' | 'manually-removed' | 'confirmed'
    | 'enhancement-started' | 'enhancement-complete' | 'board-confirmed'
    | 'review-complete' | 'agent-generated' | 'agent-saved'
    | 'synthesis-complete' | 'synthesis-failed';
  agentId: string;
  agentName: string;
  performedBy: 'system' | 'user';
  algorithmVersion?: string;
}

export interface TokenUsageEntry {
  type: 'compress' | 'agent' | 'orch' | 'orchestrator' | 'generation' | 'synthesis';
  id?: string;
  inputTokens: number;
  outputTokens: number;
}

// ─── Auto-select request/response ───────────────────────────────────────────

export interface AutoSelectRequest {
  case_context: string;
  input_category: string;
  complexity_score: number;
  excluded_agents: string[];
  custom_agents?: Array<{ id: string; name: string; tags: string[] }>;
}

export interface CoverageAssessment {
  high_confidence_count: number;
  threshold_met: boolean;
}

export interface AutoSelectResponse {
  selected_agents: Array<{
    id: string;
    name: string;
    expertise_tags: string[];
    confidence_score: number;
    selection_reason: string;
  }>;
  seventh_slot_eligible: boolean;
  seventh_slot_reason: string;
  insufficient_pool: boolean;
  algorithm_version: string;
  selection_timestamp: string;
  coverage_assessment?: CoverageAssessment;
}

// ─── Enhancement types ──────────────────────────────────────────────────────

export interface EnhancementResult {
  enhancement_status: 'enhanced' | 'partial' | 'blocked';
  refined_prompt: string;
  follow_up_questions: string[];
  changes_made: string[];
  security_flags: string[];
  overall_security_level: 'clean' | 'caution' | 'blocked';
  inferred_intent: string;
  /** What the refined request relies on that the person has not confirmed. Older servers omit it. */
  unresolved_assumptions?: string[];
}

export interface Clarification {
  question: string;
  answer: string;
}

// ─── Gap detection + pool expansion ─────────────────────────────────────────

export interface RecommendedProfession {
  title: string;
  rationale: string;
  suggestedExpertiseTags: string[];
}

export interface CustomAgent {
  id: string;
  name: string;
  abbr: string;
  group: string;
  accentColor: string;
  bgColor: string;
  expertiseTags: string[];
  systemPrompt: string;
  createdBy: string;
  createdAt: string;
  active: boolean;
}

// ─── Coding-agent prompt synthesis (prompt-synthesize) ──────────────────────

export type SynthesisStatus = 'idle' | 'running' | 'done' | 'error';

/** One reviewer's output as sent to prompt-synthesize. */
export interface SynthesisReviewInput {
  id: string;
  name: string;
  custom: boolean;
  result: Record<string, unknown>;
}

/** Request body for the prompt-synthesize Edge Function. */
export interface SynthesisRequest {
  original_input: string;
  final_prompt: string;
  clarifications: Clarification[];
  enhancement: {
    inferred_intent: string;
    changes_made: string[];
    security_flags: string[];
    unresolved_assumptions: string[];
  } | null;
  agent_reviews: SynthesisReviewInput[];
  verdict: Record<string, unknown> | null;
}

export type BriefReadiness = 'ready' | 'ready_with_assumptions' | 'blocked' | 'investigation_only';

/**
 * Structured coding-agent brief returned by prompt-synthesize. Mirrors the
 * Edge Function's BRIEF_SCHEMA; `sources` hold reviewer ids, 'user', 'verdict'
 * or 'synthesis'.
 */
export interface CodingBrief {
  title: string;
  readiness: BriefReadiness;
  readiness_reason: string;
  goal: string;
  context: string;
  scope: { in_scope: string[]; out_of_scope: string[] };
  requirements: Array<{
    id: string;
    priority: 'must' | 'should' | 'could';
    statement: string;
    rationale: string;
    sources: string[];
  }>;
  expanded_ideas: Array<{
    idea: string;
    why: string;
    disposition: 'included' | 'deferred';
    sources: string[];
  }>;
  guardrails: Array<{
    rule: string;
    reason: string;
    severity: 'hard' | 'soft';
    category: string;
    sources: string[];
  }>;
  plan: Array<{ step: string; details: string; done_when: string }>;
  acceptance_criteria: Array<{ criterion: string; verify_by: string }>;
  assumptions: Array<{ assumption: string; check: string; if_wrong: string }>;
  open_questions: Array<{ question: string; blocking: boolean; default_answer: string }>;
  stop_conditions: string[];
  conflicts_resolved: Array<{ topic: string; positions: string; decision: string; reasoning: string }>;
  /** Instructions found embedded in the input and left out; `paraphrase` never holds the payload. */
  discarded_input: Array<{ source: string; paraphrase: string; reason: string }>;
}

export interface SynthesisResult {
  brief: CodingBrief;
  prompt: string;        // deterministic Markdown rendering of `brief`
  model: string;         // model requested
  servedModel: string;   // model that produced it (differs after a refusal fallback)
  warnings: string[];
  generatedAt: string;   // ISO timestamp
}

// ─── Unified workflow state ─────────────────────────────────────────────────

export type UnifiedPhase =
  | 'idle'           // User enters prompt
  | 'enhancing'      // prompt-enhance in flight (initial stage)
  | 'clarifying'     // Follow-up questions shown, user answering
  | 'enhanced'       // Final enhanced prompt ready for review
  | 'selecting'      // counsel-auto-select in flight
  | 'board_preview'  // Read-only board shown, user confirms
  | 'reviewing'      // multi-agent-review in flight
  | 'complete'       // Results shown (may include gap recommendations)
  | 'generating'     // AI generating new agent definitions
  | 'error';

export interface UnifiedState {
  phase: UnifiedPhase;

  // Enhancement (Steps 1-2)
  originalInput: string;
  enhancedPrompt: string;
  enhancementResult: EnhancementResult | null;
  followUpQuestions: string[];
  clarifications: Clarification[];
  enhancementTokenUsage: TokenUsageEntry[];

  // Board selection (Step 3)
  selectedMembers: CounselMember[];
  insufficientCoverage: boolean;
  algorithmVersion: string;
  selectionTimestamp: string | null;
  fallbackMode: boolean;

  // Review (Step 4)
  agentResults: Record<string, Record<string, unknown>>;
  orchestratorResult: Record<string, unknown> | null;
  reviewTokenUsage: TokenUsageEntry[];
  recommendedProfessions: RecommendedProfession[];

  // Agent generation (Step 5)
  generatingProfession: string | null;
  generatedAgents: CustomAgent[];
  generationTokenUsage: TokenUsageEntry[];

  // Coding-agent prompt synthesis (Step 6) — runs after the review completes,
  // tracked separately from `phase` so results stay on screen while it runs.
  synthesisStatus: SynthesisStatus;
  synthesisRunId: number;           // stale-response guard; 0 = none started
  synthesisStartedAt: number | null; // epoch ms, for the elapsed timer
  synthesisResult: SynthesisResult | null;
  synthesisError: string;
  synthesisTokenUsage: TokenUsageEntry[]; // cumulative across regenerations

  // Cross-cutting
  auditLog: AuditEntry[];
  errorMessage: string;
  /** Tokens the failed request spent (a failed run is still billed). */
  errorTokenUsage: TokenUsageEntry[];
}

// ─── Legacy types (kept for backward compat during migration) ───────────────

export interface SeventhSlotStatus {
  eligible: boolean;
  reason: string;
}

export interface CounselState {
  phase: 'idle' | 'selecting' | 'selection_review' | 'reviewing' | 'complete';
  selectedMembers: CounselMember[];
  seventhSlotStatus: SeventhSlotStatus;
  insufficientPool: boolean;
  algorithmVersion: string;
  auditLog: AuditEntry[];
  selectionTimestamp: string | null;
  reviewStartTimestamp: string | null;
  fallbackMode: boolean;
}
