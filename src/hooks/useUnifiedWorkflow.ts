import { useReducer, useCallback, useEffect, useRef } from 'react';
import { supabase } from '../lib/supabase';
import { getAuthHeaders } from '../lib/auth';
import { BUILTIN_AGENTS } from '../data/agentRegistry';
import type {
  UnifiedState,
  UnifiedPhase,
  CounselMember,
  AuditEntry,
  TokenUsageEntry,
  AutoSelectResponse,
  EnhancementResult,
  Clarification,
  RecommendedProfession,
  CustomAgent,
  SynthesisRequest,
  SynthesisResult,
  CodingBrief,
} from '../types/counsel';

// ─── Constants ──────────────────────────────────────────────────────────────

// The reviewers that sit on every board (Security, QA, Scope Cutter, Platform &
// Run Cost). Selection itself runs on the server (counsel-auto-select); these
// are only the fallback board when that call fails.
const DEFAULT_ON_IDS = new Set(BUILTIN_AGENTS.filter(a => a.defaultOn).map(a => a.id));

const FALLBACK_AGENTS: CounselMember[] = BUILTIN_AGENTS
  .filter(a => a.defaultOn)
  .map(def => ({
    id: def.id,
    name: def.name,
    expertiseTags: def.expertiseTags,
    confidenceScore: 1.0,
    selectionReason: 'Default reviewer',
    status: 'auto-selected' as const,
    selectionTimestamp: new Date().toISOString(),
    isDefaultOn: true,
  }));

// ─── Helpers ────────────────────────────────────────────────────────────────

function auditEntry(
  action: AuditEntry['action'],
  agentId: string,
  agentName: string,
  performedBy: AuditEntry['performedBy'],
  algorithmVersion?: string,
): AuditEntry {
  return {
    timestamp: new Date().toISOString(),
    action,
    agentId,
    agentName,
    performedBy,
    algorithmVersion,
  };
}

// ─── Authenticated fetch with 401 retry ─────────────────────────────────────

/** An error from an Edge Function. A failed run still reports the tokens it spent. */
class RequestError extends Error {
  tokenUsage: TokenUsageEntry[];
  constructor(message: string, tokenUsage: TokenUsageEntry[]) {
    super(message);
    this.name = 'RequestError';
    this.tokenUsage = tokenUsage;
  }
}

function tokenEntries(v: unknown): TokenUsageEntry[] {
  if (!Array.isArray(v)) return [];
  return v.filter((t): t is TokenUsageEntry =>
    !!t && typeof t === 'object' &&
    typeof (t as TokenUsageEntry).inputTokens === 'number' &&
    typeof (t as TokenUsageEntry).outputTokens === 'number');
}

/** Build an Error that carries the Edge Function's own message and token usage when it sent them. */
async function errorFromResponse(res: Response): Promise<Error> {
  let detail = '';
  let tokenUsage: TokenUsageEntry[] = [];
  try {
    const body = await res.json();
    if (body && typeof body.error === 'string') detail = body.error;
    tokenUsage = tokenEntries(body?.tokenUsage);
  } catch { /* non-JSON body */ }
  return new RequestError(detail ? `${detail} (${res.status})` : `Request failed: ${res.status}`, tokenUsage);
}

/** What a failed request spent, for the error banner and the session totals. */
function spentBy(err: unknown): TokenUsageEntry[] {
  return err instanceof RequestError ? err.tokenUsage : [];
}

async function authFetch(
  url: string,
  body: Record<string, unknown> | SynthesisRequest,
  signal?: AbortSignal,
): Promise<Response> {
  const headers = await getAuthHeaders();
  const res = await fetch(url, {
    method: 'POST',
    headers,
    body: JSON.stringify(body),
    signal,
  });

  if (res.status === 401) {
    // Token may have expired — try refreshing the session once
    const { error } = await supabase.auth.refreshSession();
    if (error) {
      await supabase.auth.signOut();
      throw new Error('SESSION_EXPIRED');
    }
    const retryHeaders = await getAuthHeaders();
    const retry = await fetch(url, {
      method: 'POST',
      headers: retryHeaders,
      body: JSON.stringify(body),
      signal,
    });
    if (!retry.ok) throw await errorFromResponse(retry);
    return retry;
  }

  if (!res.ok) throw await errorFromResponse(res);
  return res;
}

// ─── Server-sent events reader (prompt-synthesize streams its result) ───────

type SynthesisEvent =
  | { type: 'started'; request_id?: string }
  | { type: 'heartbeat'; elapsed_ms?: number }
  | {
      type: 'result';
      brief: CodingBrief;
      prompt: string;
      model: string;
      served_model: string;
      warnings?: string[];
      tokenUsage?: TokenUsageEntry[];
    }
  | { type: 'error'; code?: string; error: string; tokenUsage?: TokenUsageEntry[] };

async function readSse(res: Response, onEvent: (event: SynthesisEvent) => void): Promise<void> {
  if (!res.body) throw new Error('Empty response body');
  const reader = res.body.getReader();
  const decoder = new TextDecoder();
  let buffer = '';
  const flush = (chunk: string) => {
    const data = chunk
      .split('\n')
      .filter(line => line.startsWith('data:'))
      .map(line => line.slice(5).trimStart())
      .join('\n');
    if (!data) return;
    let event: SynthesisEvent;
    try {
      event = JSON.parse(data) as SynthesisEvent;
    } catch {
      return; // a malformed event is skipped; a missing result is reported by the caller
    }
    onEvent(event);
  };
  for (;;) {
    const { value, done } = await reader.read();
    if (done) break;
    buffer += decoder.decode(value, { stream: true });
    let sep: number;
    while ((sep = buffer.indexOf('\n\n')) >= 0) {
      flush(buffer.slice(0, sep));
      buffer = buffer.slice(sep + 2);
    }
  }
  buffer += decoder.decode();
  if (buffer.trim()) flush(buffer);
}

// ─── Initial state ──────────────────────────────────────────────────────────

const INITIAL_STATE: UnifiedState = {
  phase: 'idle',
  originalInput: '',
  enhancedPrompt: '',
  enhancementResult: null,
  followUpQuestions: [],
  clarifications: [],
  enhancementTokenUsage: [],
  selectedMembers: [],
  insufficientCoverage: false,
  algorithmVersion: '',
  selectionTimestamp: null,
  fallbackMode: false,
  agentResults: {},
  orchestratorResult: null,
  reviewTokenUsage: [],
  recommendedProfessions: [],
  generatingProfession: null,
  generatedAgents: [],
  generationTokenUsage: [],
  synthesisStatus: 'idle',
  synthesisRunId: 0,
  synthesisStartedAt: null,
  synthesisResult: null,
  synthesisError: '',
  synthesisTokenUsage: [],
  auditLog: [],
  errorMessage: '',
  errorTokenUsage: [],
};

// ─── Reducer actions ────────────────────────────────────────────────────────

type Action =
  | { type: 'START_ENHANCE'; payload: { input: string } }
  | { type: 'ENHANCE_COMPLETE'; payload: {
      result: EnhancementResult;
      tokenUsage: TokenUsageEntry[];
    }}
  | { type: 'SET_CLARIFICATIONS'; payload: { clarifications: Clarification[] } }
  | { type: 'FURTHER_ENHANCE_COMPLETE'; payload: {
      result: EnhancementResult;
      tokenUsage: TokenUsageEntry[];
    }}
  | { type: 'SKIP_TO_REVIEW'; payload: { input: string } }
  | { type: 'SUBMIT_TO_BOARD'; payload: { finalPrompt: string } }
  | { type: 'START_SELECT' }
  | { type: 'SELECT_COMPLETE'; payload: {
      members: CounselMember[];
      insufficientCoverage: boolean;
      algorithmVersion: string;
      selectionTimestamp: string;
      fallbackMode: boolean;
    }}
  | { type: 'CONFIRM_BOARD' }
  | { type: 'REVIEW_COMPLETE'; payload: {
      agentResults: Record<string, Record<string, unknown>>;
      orchestratorResult: Record<string, unknown> | null;
      tokenUsage: TokenUsageEntry[];
      recommendedProfessions: RecommendedProfession[];
    }}
  | { type: 'START_GENERATION'; payload: { profession: string } }
  | { type: 'GENERATION_COMPLETE'; payload: {
      agent: CustomAgent;
      tokenUsage: TokenUsageEntry[];
    }}
  | { type: 'START_SYNTHESIS'; payload: { runId: number; startedAt: number } }
  | { type: 'SYNTHESIS_COMPLETE'; payload: {
      runId: number;
      result: SynthesisResult;
      tokenUsage: TokenUsageEntry[];
    }}
  | { type: 'SYNTHESIS_FAILED'; payload: {
      runId: number;
      message: string;
      tokenUsage: TokenUsageEntry[];
    }}
  | { type: 'SET_ERROR'; payload: { message: string; phase?: UnifiedPhase; tokenUsage?: TokenUsageEntry[]; stage?: 'enhancement' | 'review' } }
  | { type: 'HARD_RESET' };

function blockedMessage(result: EnhancementResult): string {
  const reasons = result.security_flags.filter(f => f.trim() !== '');
  return reasons.length > 0
    ? `Enhancement blocked: ${reasons.join(', ')}`
    : 'Enhancement blocked by the input safety check.';
}

function reducer(state: UnifiedState, action: Action): UnifiedState {
  switch (action.type) {
    case 'START_ENHANCE':
      return {
        ...state,
        phase: 'enhancing',
        originalInput: action.payload.input,
        enhancedPrompt: '',
        enhancementResult: null,
        followUpQuestions: [],
        clarifications: [],
        enhancementTokenUsage: [],
        errorMessage: '',
        errorTokenUsage: [],
        auditLog: [
          ...state.auditLog,
          auditEntry('enhancement-started', '', '', 'system'),
        ],
      };

    case 'ENHANCE_COMPLETE': {
      const result = normalizeEnhancement(action.payload.result);
      const { tokenUsage } = action.payload;
      const hasQuestions = result.follow_up_questions.length > 0;
      return {
        ...state,
        phase: result.enhancement_status === 'blocked' ? 'error' : (hasQuestions ? 'clarifying' : 'enhanced'),
        enhancementResult: result,
        enhancedPrompt: result.refined_prompt,
        followUpQuestions: result.follow_up_questions,
        enhancementTokenUsage: tokenUsage,
        errorMessage: result.enhancement_status === 'blocked' ? blockedMessage(result) : '',
        // A blocked request was still billed.
        errorTokenUsage: result.enhancement_status === 'blocked' ? tokenUsage : [],
        auditLog: [
          ...state.auditLog,
          auditEntry('enhancement-complete', '', result.enhancement_status, 'system'),
        ],
      };
    }

    case 'SET_CLARIFICATIONS':
      return {
        ...state,
        phase: 'enhancing',
        clarifications: action.payload.clarifications,
      };

    case 'FURTHER_ENHANCE_COMPLETE': {
      const result = normalizeEnhancement(action.payload.result);
      const { tokenUsage } = action.payload;
      // The second pass can be blocked too: stop there, as the first pass does.
      const blocked = result.enhancement_status === 'blocked';
      return {
        ...state,
        phase: blocked ? 'error' : 'enhanced',
        enhancementResult: result,
        enhancedPrompt: result.refined_prompt,
        followUpQuestions: [],
        enhancementTokenUsage: [...state.enhancementTokenUsage, ...tokenUsage],
        errorMessage: blocked ? blockedMessage(result) : '',
        errorTokenUsage: blocked ? tokenUsage : [],
        auditLog: [
          ...state.auditLog,
          auditEntry('enhancement-complete', '', blocked ? 'blocked' : 'further', 'system'),
        ],
      };
    }

    case 'SKIP_TO_REVIEW':
      return {
        ...state,
        phase: 'selecting',
        originalInput: action.payload.input,
        enhancedPrompt: action.payload.input,
      };

    case 'SUBMIT_TO_BOARD':
      // Nothing to review: stay on the screen instead of waiting for a board that never comes.
      if (action.payload.finalPrompt.trim() === '') return state;
      return {
        ...state,
        phase: 'selecting',
        enhancedPrompt: action.payload.finalPrompt,
      };

    case 'START_SELECT':
      return {
        ...state,
        phase: 'selecting',
        selectedMembers: [],
        insufficientCoverage: false,
      };

    case 'SELECT_COMPLETE': {
      const { members, insufficientCoverage, algorithmVersion, selectionTimestamp, fallbackMode } = action.payload;
      const selectAudit: AuditEntry[] = members.map(m =>
        auditEntry('auto-selected', m.id, m.name, 'system', algorithmVersion)
      );
      return {
        ...state,
        phase: 'board_preview',
        selectedMembers: members,
        insufficientCoverage,
        algorithmVersion,
        selectionTimestamp,
        fallbackMode,
        auditLog: [...state.auditLog, ...selectAudit],
      };
    }

    case 'CONFIRM_BOARD': {
      const confirmAudit: AuditEntry[] = state.selectedMembers.map(m =>
        auditEntry('board-confirmed', m.id, m.name, 'user')
      );
      return {
        ...state,
        phase: 'reviewing',
        auditLog: [...state.auditLog, ...confirmAudit],
      };
    }

    case 'REVIEW_COMPLETE': {
      const { agentResults, orchestratorResult, tokenUsage, recommendedProfessions } = action.payload;
      return {
        ...state,
        phase: 'complete',
        agentResults,
        orchestratorResult,
        reviewTokenUsage: tokenUsage,
        recommendedProfessions,
        auditLog: [
          ...state.auditLog,
          auditEntry('review-complete', '', String(orchestratorResult?.verdict ?? ''), 'system'),
        ],
      };
    }

    case 'START_GENERATION':
      return {
        ...state,
        phase: 'generating',
        generatingProfession: action.payload.profession,
      };

    case 'GENERATION_COMPLETE': {
      const { agent, tokenUsage } = action.payload;
      return {
        ...state,
        phase: 'complete',
        generatingProfession: null,
        generatedAgents: [...state.generatedAgents, agent],
        generationTokenUsage: [...state.generationTokenUsage, ...tokenUsage],
        auditLog: [
          ...state.auditLog,
          auditEntry('agent-generated', agent.id, agent.name, 'system'),
        ],
      };
    }

    case 'START_SYNTHESIS':
      return {
        ...state,
        synthesisStatus: 'running',
        synthesisRunId: action.payload.runId,
        synthesisStartedAt: action.payload.startedAt,
        synthesisError: '',
      };

    case 'SYNTHESIS_COMPLETE': {
      // Ignore a response from a run that was superseded or reset.
      if (action.payload.runId !== state.synthesisRunId) return state;
      const { result, tokenUsage } = action.payload;
      return {
        ...state,
        synthesisStatus: 'done',
        synthesisResult: result,
        synthesisError: '',
        synthesisTokenUsage: [...state.synthesisTokenUsage, ...tokenUsage],
        auditLog: [
          ...state.auditLog,
          auditEntry('synthesis-complete', '', result.servedModel, 'system'),
        ],
      };
    }

    case 'SYNTHESIS_FAILED': {
      if (action.payload.runId !== state.synthesisRunId) return state;
      return {
        ...state,
        synthesisStatus: 'error',
        synthesisError: action.payload.message,
        // Failed runs can still have spent tokens (e.g. hit max_tokens); count them.
        synthesisTokenUsage: [...state.synthesisTokenUsage, ...action.payload.tokenUsage],
        auditLog: [
          ...state.auditLog,
          auditEntry('synthesis-failed', '', action.payload.message.slice(0, 80), 'system'),
        ],
      };
    }

    case 'SET_ERROR': {
      // A failed run was still billed: keep its tokens with the stage that spent them.
      const spent = action.payload.tokenUsage ?? [];
      return {
        ...state,
        phase: action.payload.phase ?? 'error',
        errorMessage: action.payload.message,
        errorTokenUsage: spent,
        enhancementTokenUsage: action.payload.stage === 'enhancement'
          ? [...state.enhancementTokenUsage, ...spent]
          : state.enhancementTokenUsage,
        reviewTokenUsage: action.payload.stage === 'review'
          ? [...state.reviewTokenUsage, ...spent]
          : state.reviewTokenUsage,
      };
    }

    case 'HARD_RESET':
      return INITIAL_STATE;

    default:
      return state;
  }
}

// ─── Response normalization ────────────────────────────────────────────────
// Model output is JSON the server passes through; never trust its shape in render.

function strings(v: unknown): string[] {
  return Array.isArray(v) ? v.filter((x): x is string => typeof x === 'string') : [];
}

function normalizeEnhancement(result: EnhancementResult): EnhancementResult {
  return {
    ...result,
    refined_prompt: typeof result.refined_prompt === 'string' ? result.refined_prompt : '',
    follow_up_questions: strings(result.follow_up_questions),
    changes_made: strings(result.changes_made),
    security_flags: strings(result.security_flags),
    inferred_intent: typeof result.inferred_intent === 'string' ? result.inferred_intent : '',
    unresolved_assumptions: strings(result.unresolved_assumptions),
  };
}

/** The orchestrator asks for snake_case `suggested_expertise_tags`; the UI type is camelCase. */
function toProfessions(raw: unknown): RecommendedProfession[] {
  if (!Array.isArray(raw)) return [];
  return raw
    .filter((p): p is Record<string, unknown> => !!p && typeof p === 'object')
    .filter(p => typeof p.title === 'string' && p.title.trim() !== '')
    .map(p => ({
      title: String(p.title),
      rationale: typeof p.rationale === 'string' ? p.rationale : '',
      suggestedExpertiseTags: strings(p.suggestedExpertiseTags ?? p.suggested_expertise_tags),
    }));
}

const VALID_VERDICTS = new Set(['approve', 'approve_with_conditions', 'defer', 'reject']);

const STRICT_VERDICTS = new Set(['approve_with_conditions', 'defer', 'reject']);

/** True when the orchestrator produced a real verdict (not a repaired/truncated placeholder). */
function hasValidVerdict(orch: Record<string, unknown> | null | undefined): boolean {
  if (!orch || orch._truncated || orch._repaired || orch._refused) return false;
  return typeof orch.verdict === 'string' && VALID_VERDICTS.has(orch.verdict);
}

/**
 * The verdict to send to the coding-prompt step: a whole one, or a cut-off,
 * repaired or malformed one that still holds the prompt back (a reject, a
 * defer, conditions, or an explicit "do not proceed"). A damaged approval is
 * never sent. The verdict panel (OrchestratorPanel) shows the same cases.
 */
export function verdictForSynthesis(orch: Record<string, unknown> | null | undefined): Record<string, unknown> | null {
  if (!orch || orch._refused) return null;
  if (hasValidVerdict(orch)) return orch;
  const strict = typeof orch.verdict === 'string' && STRICT_VERDICTS.has(orch.verdict);
  return strict || orch.approved_to_proceed === false ? orch : null;
}

// ─── Synthesis request builder ─────────────────────────────────────────────

const SYNTHESIS_URL = `${import.meta.env.VITE_SUPABASE_URL}/functions/v1/prompt-synthesize`;

const STREAM_CLOSED_MESSAGE =
  'The connection closed before the coding-agent prompt was finished. The Edge Function ' +
  'most likely hit its time limit (150 s on the Supabase free plan). Try again, or run the ' +
  'review with fewer agents.';

function buildSynthesisRequest(
  s: UnifiedState,
  agentResults: Record<string, Record<string, unknown>>,
  orchestratorResult: Record<string, unknown> | null,
  reviewedPrompt: string,
): SynthesisRequest {
  const members = new Map(s.selectedMembers.map(m => [m.id, m]));
  return {
    original_input: s.originalInput || reviewedPrompt,
    final_prompt: reviewedPrompt,
    clarifications: s.clarifications
      .map(c => ({ question: c.question ?? '', answer: (c.answer ?? '').trim() }))
      .filter(c => c.question !== '' && c.answer !== ''),
    enhancement: s.enhancementResult
      ? {
          inferred_intent: s.enhancementResult.inferred_intent ?? '',
          changes_made: s.enhancementResult.changes_made ?? [],
          security_flags: s.enhancementResult.security_flags ?? [],
          unresolved_assumptions: s.enhancementResult.unresolved_assumptions ?? [],
        }
      : null,
    agent_reviews: Object.entries(agentResults).map(([id, result]) => ({
      id,
      name: members.get(id)?.name ?? id,
      custom: members.get(id)?.isCustom ?? false,
      result,
    })),
    // A placeholder from JSON recovery is not a verdict; synthesize from the reviews alone.
    verdict: verdictForSynthesis(orchestratorResult),
  };
}

// ─── Hook ───────────────────────────────────────────────────────────────────

export function useUnifiedWorkflow(customAgents: CustomAgent[] = []) {
  const [state, dispatch] = useReducer(reducer, INITIAL_STATE);

  // Latest state for async callbacks that must not re-create on every change.
  const stateRef = useRef(state);
  useEffect(() => { stateRef.current = state; });

  // Synthesis bookkeeping: monotonically increasing run id + abort handle.
  const synthRunRef = useRef(0);
  const synthAbortRef = useRef<AbortController | null>(null);
  useEffect(() => () => synthAbortRef.current?.abort(), []);

  // Persist audit log to localStorage (last 500 entries)
  useEffect(() => {
    if (state.auditLog.length === 0) return;
    const trimmed = state.auditLog.slice(-500);
    localStorage.setItem('counsel-audit-log', JSON.stringify(trimmed));
  }, [state.auditLog]);

  // ── Enhancement ─────────────────────────────────────────────────────────

  const enhance = useCallback(async (input: string): Promise<void> => {
    dispatch({ type: 'START_ENHANCE', payload: { input } });
    try {
      const res = await authFetch(
        `${import.meta.env.VITE_SUPABASE_URL}/functions/v1/prompt-enhance`,
        { input, stage: 'initial', source_app: 'unified-workflow' },
      );
      const data = await res.json();
      dispatch({
        type: 'ENHANCE_COMPLETE',
        payload: {
          result: data.enhancementResult as EnhancementResult,
          tokenUsage: data.tokenUsage as TokenUsageEntry[],
        },
      });
    } catch (err) {
      dispatch({
        type: 'SET_ERROR',
        payload: { message: err instanceof Error ? err.message : 'Enhancement failed', tokenUsage: spentBy(err), stage: 'enhancement' },
      });
    }
  }, []);

  const submitClarifications = useCallback(async (clarifications: Clarification[]): Promise<void> => {
    dispatch({ type: 'SET_CLARIFICATIONS', payload: { clarifications } });
    try {
      const res = await authFetch(
        `${import.meta.env.VITE_SUPABASE_URL}/functions/v1/prompt-enhance`,
        { input: state.originalInput, stage: 'further', clarifications, source_app: 'unified-workflow' },
      );
      const data = await res.json();
      dispatch({
        type: 'FURTHER_ENHANCE_COMPLETE',
        payload: {
          result: data.enhancementResult as EnhancementResult,
          tokenUsage: data.tokenUsage as TokenUsageEntry[],
        },
      });
    } catch (err) {
      dispatch({
        type: 'SET_ERROR',
        payload: { message: err instanceof Error ? err.message : 'Further enhancement failed', tokenUsage: spentBy(err), stage: 'enhancement' },
      });
    }
  }, [state.originalInput]);

  // ── Board selection ─────────────────────────────────────────────────────

  const selectBoard = useCallback(async (promptText: string): Promise<void> => {
    // Build custom_agents payload for the Edge Function
    const customPayload = customAgents
      .filter(a => a.active)
      .map(a => ({ id: a.id, name: a.name, tags: a.expertiseTags }));

    try {
      const res = await authFetch(
        `${import.meta.env.VITE_SUPABASE_URL}/functions/v1/counsel-auto-select`,
        {
          case_context: promptText,
          // Ignored by the current server (it selects from the text alone);
          // kept so an older deployed function still accepts the request.
          input_category: 'all',
          complexity_score: 5,
          excluded_agents: [],
          custom_agents: customPayload.length > 0 ? customPayload : undefined,
          source_app: 'unified-workflow',
        },
      );

      const data: AutoSelectResponse = await res.json();

      const members: CounselMember[] = data.selected_agents.map(agent => ({
        id: agent.id,
        name: agent.name,
        expertiseTags: agent.expertise_tags,
        confidenceScore: agent.confidence_score,
        selectionReason: agent.selection_reason,
        status: 'auto-selected' as const,
        selectionTimestamp: data.selection_timestamp,
        isDefaultOn: DEFAULT_ON_IDS.has(agent.id),
        isCustom: !BUILTIN_AGENTS.some(b => b.id === agent.id),
      }));

      const insufficientCoverage = data.coverage_assessment
        ? !data.coverage_assessment.threshold_met
        : data.insufficient_pool;

      dispatch({
        type: 'SELECT_COMPLETE',
        payload: {
          members,
          insufficientCoverage,
          algorithmVersion: data.algorithm_version,
          selectionTimestamp: data.selection_timestamp,
          fallbackMode: false,
        },
      });
    } catch (err) {
      console.error('Auto-select failed, using fallback agents:', err);
      dispatch({
        type: 'SELECT_COMPLETE',
        payload: {
          members: FALLBACK_AGENTS.map(m => ({
            ...m,
            selectionTimestamp: new Date().toISOString(),
          })),
          insufficientCoverage: false,
          algorithmVersion: 'fallback-v1',
          selectionTimestamp: new Date().toISOString(),
          fallbackMode: true,
        },
      });
    }
  }, [customAgents]);

  // Auto-trigger board selection when entering 'selecting' phase
  useEffect(() => {
    if (state.phase === 'selecting' && state.enhancedPrompt) {
      selectBoard(state.enhancedPrompt);
    }
  }, [state.phase, state.enhancedPrompt, selectBoard]);

  // ── Coding-agent prompt synthesis ───────────────────────────────────────

  const runSynthesis = useCallback(async (request: SynthesisRequest): Promise<void> => {
    synthAbortRef.current?.abort();
    const controller = new AbortController();
    synthAbortRef.current = controller;
    const runId = ++synthRunRef.current;
    dispatch({ type: 'START_SYNTHESIS', payload: { runId, startedAt: Date.now() } });

    let settled = false;
    let streaming = false;
    try {
      const res = await authFetch(SYNTHESIS_URL, request, controller.signal);
      streaming = true;
      await readSse(res, (event) => {
        if (event.type === 'result') {
          settled = true;
          dispatch({
            type: 'SYNTHESIS_COMPLETE',
            payload: {
              runId,
              result: {
                brief: event.brief,
                prompt: event.prompt,
                model: event.model,
                servedModel: event.served_model,
                warnings: event.warnings ?? [],
                generatedAt: new Date().toISOString(),
              },
              tokenUsage: event.tokenUsage ?? [],
            },
          });
        } else if (event.type === 'error') {
          settled = true;
          dispatch({
            type: 'SYNTHESIS_FAILED',
            payload: { runId, message: event.error, tokenUsage: event.tokenUsage ?? [] },
          });
        }
      });
      if (!settled) {
        dispatch({ type: 'SYNTHESIS_FAILED', payload: { runId, message: STREAM_CLOSED_MESSAGE, tokenUsage: [] } });
      }
    } catch (err) {
      // Superseded or reset, or the result already arrived before the stream broke.
      if (controller.signal.aborted || settled) return;
      dispatch({
        type: 'SYNTHESIS_FAILED',
        payload: {
          runId,
          // Once the stream has started, a read error means the connection was cut.
          message: streaming
            ? STREAM_CLOSED_MESSAGE
            : err instanceof Error ? err.message : 'Prompt synthesis failed',
          tokenUsage: [],
        },
      });
    } finally {
      if (synthAbortRef.current === controller) synthAbortRef.current = null;
    }
  }, []);

  /** Re-run synthesis from the review already on screen (Retry / Regenerate). */
  const regenerateBrief = useCallback((): void => {
    const s = stateRef.current;
    if (Object.keys(s.agentResults).length === 0) return;
    void runSynthesis(buildSynthesisRequest(s, s.agentResults, s.orchestratorResult, s.enhancedPrompt));
  }, [runSynthesis]);

  // ── Review ──────────────────────────────────────────────────────────────

  const confirmBoard = useCallback((): void => {
    dispatch({ type: 'CONFIRM_BOARD' });
  }, []);

  const runReview = useCallback(async (): Promise<void> => {
    const agentIds = state.selectedMembers.map(m => m.id);
    const promptText = state.enhancedPrompt;

    // Build custom_agents payload for agents not in built-in registry
    const customPayload = customAgents
      .filter(a => agentIds.includes(a.id))
      .map(a => ({ id: a.id, name: a.name, system_prompt: a.systemPrompt }));

    try {
      const res = await authFetch(
        `${import.meta.env.VITE_SUPABASE_URL}/functions/v1/multi-agent-review`,
        {
          input: promptText,
          // The person's own words, for the Scope Cutter (it judges scope
          // against what was asked, not against the enhanced rewrite). Only
          // when the safety screen found nothing: under "caution" the refined
          // request leaves flagged text out, and the original still has it.
          original_input: state.enhancementResult?.overall_security_level === 'clean'
            ? state.originalInput || undefined
            : undefined,
          agents: agentIds,
          custom_agents: customPayload.length > 0 ? customPayload : undefined,
          // Gap analysis is off: generated agents are never saved, so its
          // recommendations led nowhere.
          coverage_insufficient: false,
          source_app: 'unified-workflow',
        },
      );

      const data = await res.json();
      const agentResults = (data.agentResults ?? {}) as Record<string, Record<string, unknown>>;
      const orchResult = (data.orchestratorResult ?? null) as Record<string, unknown> | null;
      const recommendedProfessions = toProfessions(orchResult?.recommended_professions);

      dispatch({
        type: 'REVIEW_COMPLETE',
        payload: {
          agentResults,
          orchestratorResult: orchResult,
          tokenUsage: (data.tokenUsage ?? []) as TokenUsageEntry[],
          recommendedProfessions,
        },
      });

      // Final stage: turn the board's output into one coding-agent prompt.
      // Runs in the background; the review stays on screen meanwhile.
      if (Object.keys(agentResults).length > 0) {
        void runSynthesis(buildSynthesisRequest(stateRef.current, agentResults, orchResult, promptText));
      }
    } catch (err) {
      dispatch({
        type: 'SET_ERROR',
        payload: { message: err instanceof Error ? err.message : 'Review failed', tokenUsage: spentBy(err), stage: 'review' },
      });
    }
  }, [state.selectedMembers, state.enhancedPrompt, state.originalInput, state.enhancementResult, customAgents, runSynthesis]);

  // Auto-trigger review when entering 'reviewing' phase
  useEffect(() => {
    if (state.phase === 'reviewing' && Object.keys(state.agentResults).length === 0) {
      runReview();
    }
  }, [state.phase, state.agentResults, runReview]);

  // ── Agent generation ────────────────────────────────────────────────────

  const generateAgent = useCallback(async (profession: RecommendedProfession): Promise<void> => {
    dispatch({ type: 'START_GENERATION', payload: { profession: profession.title } });
    try {
      const existingIds = [
        ...BUILTIN_AGENTS.map(a => a.id),
        ...customAgents.map(a => a.id),
      ];
      const res = await authFetch(
        `${import.meta.env.VITE_SUPABASE_URL}/functions/v1/generate-agent`,
        {
          profession_title: profession.title,
          rationale: profession.rationale,
          suggested_tags: profession.suggestedExpertiseTags,
          existing_agent_ids: existingIds,
          source_app: 'unified-workflow',
        },
      );

      const data = await res.json();
      const agentDef = data.agent_def as CustomAgent;

      dispatch({
        type: 'GENERATION_COMPLETE',
        payload: {
          agent: agentDef,
          tokenUsage: data.tokenUsage as TokenUsageEntry[],
        },
      });
    } catch (err) {
      dispatch({
        type: 'SET_ERROR',
        payload: {
          message: err instanceof Error ? err.message : 'Agent generation failed',
          phase: 'complete', // Return to results screen on generation error
        },
      });
    }
  }, [customAgents]);

  // ── Simple dispatchers ──────────────────────────────────────────────────

  const skipToReview = useCallback((input: string): void => {
    dispatch({ type: 'SKIP_TO_REVIEW', payload: { input } });
  }, []);

  const submitToBoard = useCallback((finalPrompt: string): void => {
    dispatch({ type: 'SUBMIT_TO_BOARD', payload: { finalPrompt } });
  }, []);

  const reset = useCallback((): void => {
    synthAbortRef.current?.abort();
    synthAbortRef.current = null;
    dispatch({ type: 'HARD_RESET' });
  }, []);

  const setError = useCallback((message: string): void => {
    dispatch({ type: 'SET_ERROR', payload: { message } });
  }, []);

  return {
    state,
    enhance,
    submitClarifications,
    skipToReview,
    submitToBoard,
    confirmBoard,
    generateAgent,
    regenerateBrief,
    reset,
    setError,
  };
}
