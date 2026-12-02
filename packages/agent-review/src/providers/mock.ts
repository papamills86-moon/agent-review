// A deterministic ModelClient for tests and for trying the pipeline without a
// key (AGENT_REVIEW_PROVIDER=mock). It answers every role with a fixed, valid
// shape and never touches the network.

import type { ModelClient, ModelResult, ModelRoleConfig, ModelTask } from "./types.ts";

export type MockResponder = (task: ModelTask, cfg: ModelRoleConfig) => Partial<ModelResult> & { text: string };

function defaultAnswer(task: ModelTask): string {
  switch (task.role) {
    case "compress":
      // Long enough to pass as a summary (the pipeline refuses one under 200 characters).
      return "Summary: a small web app for one team. People sign in, keep their own lists and items, and can export them as JSON. Each list belongs to one user and nobody else can read it. There is no existing code, no fixed stack and no deadline; the first version should be the smallest one that is safe to put in front of real users.";
    case "enhance_specialist":
      return task.id.endsWith("prompt_security")
        ? JSON.stringify({ injection_risks: [], safety_concerns: [], hard_flags: [], overall_security_level: "clean" })
        : JSON.stringify({ analysis: `mock ${task.id}`, issues: [], suggestions: ["Name the users."] });
    case "enhance_orchestrator":
      return JSON.stringify({
        enhancement_status: "enhanced",
        refined_prompt: "Build a small to-do web app with sign-in, per-user lists and a JSON export.",
        follow_up_questions: task.id.includes("further") ? [] : ["Who are the users?"],
        changes_made: ["Named the core features - the idea listed none."],
        security_flags: [],
        overall_security_level: "clean",
        inferred_intent: "A personal to-do app.",
        unresolved_assumptions: [],
      });
    case "reviewer":
      return JSON.stringify({
        concern_level: "medium",
        summary: `Mock review from ${task.id}.`,
        findings: ["Lists and items need an owner on every row."],
        recommendation: "Define the data model with an owner column first.",
        questions: ["Can a list be shared? Default: no."],
      });
    case "verdict":
      return JSON.stringify({
        verdict: "approve_with_conditions",
        overall_risk: "medium",
        rationale: "Build it once every row has an owner, per Security Architect.",
        required_actions: ["Add an owner to every row."],
        open_questions: ["Can a list be shared?"],
        approved_to_proceed: true,
      });
    case "synthesis":
      return JSON.stringify({
        title: "Per-user to-do app",
        readiness: "ready",
        readiness_reason: "Small and clear.",
        goal: "Ship a small to-do web app with sign-in and per-user lists.",
        context: "One person's idea; no existing code.",
        scope: { in_scope: ["Sign-in", "Lists", "JSON export"], out_of_scope: ["Sharing"] },
        requirements: [{ id: "R1", priority: "must", statement: "Each list belongs to one user and only that user can read it.", rationale: "Privacy.", sources: ["security"] }],
        expanded_ideas: [],
        guardrails: [{ rule: "Scope every query to the signed-in user.", reason: "Data isolation.", severity: "hard", category: "security", sources: ["security"] }],
        plan: [{ step: "Model users, lists and items", details: "Every row has an owner.", done_when: "Schema reviewed." }],
        acceptance_criteria: [{ criterion: "A second user cannot read the first user's lists.", verify_by: "Sign in as two users and try." }],
        assumptions: [],
        open_questions: [],
        stop_conditions: ["Stop if sign-in needs a paid service."],
        conflicts_resolved: [],
        discarded_input: [],
      });
    case "ideation":
      return JSON.stringify({
        title: "Per-user to-do app",
        standing: "A to-do app with sign-in and private lists. The board wants ownership of every row settled before anything is built.",
        directions: [
          { name: "Single-user first", what: "One person, one device, no sign-in; lists live in local storage.", gives_up: "Sign-in and sync.", size: "small", sources: ["scope"] },
          { name: "Accounts with private lists", what: "Sign-in and per-user lists on a hosted database, with every row owned.", gives_up: "Sharing.", size: "medium", sources: ["security"] },
          { name: "Shared lists for a team", what: "Lists that several people edit, with roles.", gives_up: "A quick first version.", size: "large", sources: ["security", "qa"] },
        ],
        recommended: 2,
        recommended_reason: "It is what was asked for, and the ownership rule makes it safe.",
        decide_first: [{ question: "Can a list be shared?", who: "person", default_answer: "No." }],
        not_accepted: [{ point: "Rows without an owner.", sources: ["security"] }],
        next_step: "Write down the three tables and who owns each row.",
        run_next: "Build a to-do web app where each person signs in and keeps private lists. Every list and item has an owner and nobody else can read it. Sharing is left out of the first version.",
        discarded_input: [],
      });
    case "agent_generation":
      return JSON.stringify({ id: "data-engineer", name: "Data Engineer", tags: ["etl", "pipeline", "warehouse"], system_prompt: "Data Engineer. Lens: pipelines and schemas." });
    default:
      return "{}";
  }
}

export class MockClient implements ModelClient {
  readonly provider = "mock";
  readonly calls: ModelTask[] = [];
  private readonly responder: MockResponder | undefined;

  constructor(responder?: MockResponder) {
    this.responder = responder;
  }

  async complete(task: ModelTask, cfg: ModelRoleConfig, signal?: AbortSignal): Promise<ModelResult> {
    if (signal?.aborted) throw new Error("aborted");
    this.calls.push(task);
    const r = this.responder ? this.responder(task, cfg) : { text: defaultAnswer(task) };
    return {
      text: r.text,
      stopReason: r.stopReason ?? "end_turn",
      ...(r.refusal ? { refusal: r.refusal } : {}),
      usage: r.usage ?? { inputTokens: Math.ceil((task.system.length + task.user.length) / 4), outputTokens: Math.ceil(r.text.length / 4) },
      model: r.model ?? cfg.model,
      fallbackUsed: r.fallbackUsed ?? false,
    };
  }
}

export { defaultAnswer as mockAnswer };
