// ─── Review tiers ───────────────────────────────────────────────────────────
// How much review an idea gets, as three fixed tiers a person picks by name,
// or "auto", which picks one from the idea's text. Pure data and pure
// functions: no model call, no runtime APIs.
//
// What a tier may change, and nothing else:
// - how many seats the board has (never who is always on, never the ranking);
// - whether the refine step runs in full or only as the input safety screen;
// - which model and effort write the verdict and the brief, in a runner that
//   chooses models itself (the CLI). A harness runs its own model and only
//   sees fewer or more tasks.
// A tier never turns the safety screen off: skipping the whole refine step is
// the person's own flag, not something a tier (or "auto") decides.
//
// Why these levers. With the small calls on Haiku 5.5 a reviewer costs a
// fraction of a cent, and the brief is about two thirds of a run with a key.
// So "quick" saves by writing the brief with the verdict's model and by not
// running the refining call. Inside a coding agent every task is the agent's
// own model, so there the saving is the number of tasks.
//
// "standard" is the board as it was before tiers existed. It must stay that:
// eval/ideas asserts its boards exactly.

import { MODEL_TABLE, type Effort, type ModelRole } from "./models.ts";
import { BOARD_CAP_CODE, BOARD_CAP_IDEA, MAX_REVIEWERS, selectBoard } from "./selection.ts";

export type ReviewTier = "quick" | "standard" | "deep";
/** What a person may ask for: a tier by name, or the pick from the idea's text. */
export type TierChoice = ReviewTier | "auto";

export const REVIEW_TIERS: readonly ReviewTier[] = ["quick", "standard", "deep"];
export const TIER_CHOICES: readonly TierChoice[] = [...REVIEW_TIERS, "auto"];
export const DEFAULT_TIER: ReviewTier = "standard";

/** A change to one role's call. Only what a tier may touch: never the provider, thinking or fallbacks. */
export interface TierModelOverride {
  model?: string;
  effort?: Effort;
  max_tokens?: number;
}

export interface TierDef {
  id: ReviewTier;
  /** One line for help text and previews. */
  summary: string;
  /** "screen": only the input safety screen runs, with no rewrite and no questions. "full": all three specialists and the refining call. */
  refine: "screen" | "full";
  /** Seats on the board for an idea and for a request that contains code. Never above MAX_REVIEWERS. */
  cap_idea: number;
  cap_code: number;
  /** Laid over the runner's model table before the person's own settings, which always win. */
  models: Partial<Record<ModelRole, TierModelOverride>>;
}

export const TIERS: Readonly<Record<ReviewTier, TierDef>> = {
  quick: {
    id: "quick",
    summary: "safety screen only, the always-on reviewers plus the best-matching specialist, brief on the verdict's model",
    refine: "screen",
    cap_idea: 5,
    cap_code: 5,
    // The brief on the verdict's model at half the price per token. No model id here: models.ts is the one place they live.
    models: { synthesis: { model: MODEL_TABLE.verdict.model, effort: "medium", max_tokens: 16000 } },
  },
  standard: {
    id: "standard",
    summary: "refine and ask, two specialist seats for an idea and three for code",
    refine: "full",
    cap_idea: BOARD_CAP_IDEA,
    cap_code: BOARD_CAP_CODE,
    models: {},
  },
  deep: {
    id: "deep",
    summary: "refine and ask, a full board of seven, more effort on the verdict and the brief",
    refine: "full",
    cap_idea: MAX_REVIEWERS,
    cap_code: MAX_REVIEWERS,
    // Thinking counts against max_tokens on both models, so more effort needs more room.
    models: { verdict: { effort: "medium", max_tokens: 6000 }, synthesis: { effort: "high", max_tokens: 48000 } },
  },
};

export function isReviewTier(v: unknown): v is ReviewTier {
  return typeof v === "string" && (REVIEW_TIERS as readonly string[]).includes(v);
}

export function isTierChoice(v: unknown): v is TierChoice {
  return v === "auto" || isReviewTier(v);
}

/** The seat caps selectBoard() takes for a tier. */
export function tierCaps(tier: ReviewTier): { idea: number; code: number } {
  const t = TIERS[tier];
  return { idea: t.cap_idea, code: t.cap_code };
}

// ─── "auto": the tier from the idea's text ──────────────────────────────────
// Deterministic and free, like board selection, and built on it: the signal
// is how many specialists the text calls for, counted with the same triggers.
// Only built-in reviewers are counted, so the pick is the same whatever custom
// reviewers a command happens to load.
//
// The thresholds are guesses, not measurements. Known cost of the quick pick:
// a vague one-liner is exactly what the clarifying questions are for, and it
// is also what lands here. The brief still lists what it assumed.

/**
 * A request under both of these is short: a sentence or two. The ten eval ideas run from 29 to 54
 * words (one is a five-word one-liner), and a request of that size says enough to be worth refining.
 * The character limit is for text written without spaces between words.
 */
export const AUTO_SHORT_MAX_WORDS = 25;
export const AUTO_SHORT_MAX_CHARS = 160;
/** Short, no code and at most this many specialists matched: quick. Its board seats one. */
export const AUTO_QUICK_MAX_SPECIALISTS = 1;
/** This many specialists matched: deep. A standard board seats two for an idea, so two or more would go unseated. */
export const AUTO_DEEP_MIN_SPECIALISTS = 4;

export interface TierPick {
  tier: ReviewTier;
  /** Fixed words and counts only: never text from the request. */
  reason: string;
  signals: { words: number; chars: number; code_mode: boolean; specialists: number };
}

export function pickTier(text: string): TierPick {
  const body = typeof text === "string" ? text.trim() : "";
  const standard = selectBoard({ text: body });
  const specialists = standard.members.filter((m) => !m.pinned).length + standard.passed_over.length;
  const words = body.split(/\s+/).filter(Boolean).length;
  const chars = body.length;
  const signals = { words, chars, code_mode: standard.code_mode, specialists };
  const matched = `${specialists} specialist reviewer${specialists === 1 ? "" : "s"} matched`;
  if (specialists >= AUTO_DEEP_MIN_SPECIALISTS) {
    return { tier: "deep", reason: `${matched}, more than a standard board seats`, signals };
  }
  const short = words < AUTO_SHORT_MAX_WORDS && chars < AUTO_SHORT_MAX_CHARS;
  if (short && !standard.code_mode && specialists <= AUTO_QUICK_MAX_SPECIALISTS) {
    return { tier: "quick", reason: `a short request without code, ${matched}`, signals };
  }
  return { tier: "standard", reason: standard.code_mode ? `the request contains code, ${matched}` : `${matched}`, signals };
}
