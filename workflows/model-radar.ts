import * as os from "node:os";
import * as path from "node:path";
import {
  buildRoutingPlan,
  scanModelRadar,
  upsertBenchmarkModels,
} from "../src/router-engine.mjs";

const { workflow, step, agent, ask, skip, stop, title, tags, every } = T3;

const NewModelSchema = Schema.Struct({
  slug: Schema.String,
  instanceId: Schema.String,
  label: Schema.String,
  lab: Schema.String,
  pool: Schema.String,
  templateUsed: Schema.NullOr(Schema.String),
});

const RadarScanSchema = Schema.Struct({
  checkedAt: Schema.String,
  benchmarkUpdatedAt: Schema.NullOr(Schema.String),
  benchmarkAgeDays: Schema.Number,
  staleAfterDays: Schema.Number,
  hasNewModels: Schema.Boolean,
  staleBenchmarks: Schema.Boolean,
  newModels: Schema.Array(NewModelSchema),
  knownModelCount: Schema.Number,
  liveCatalogCount: Schema.Number,
});

const ScoreSetSchema = Schema.Struct({
  backend_coding: Schema.Number,
  frontend_ui: Schema.Number,
  architecture_reasoning: Schema.Number,
  workflows_orchestration: Schema.Number,
  debugging_audit: Schema.Number,
  fast_iteration: Schema.Number,
});

const EffortEvidenceSchema = Schema.Struct({
  effort: Schema.Literals(["low", "medium", "high", "xhigh", "max"]),
  aaIndex: Schema.Number,
  outputTokensK: Schema.NullOr(Schema.Number),
  costUsd: Schema.NullOr(Schema.Number),
});

const ModelProposalSchema = Schema.Struct({
  slug: Schema.String,
  label: Schema.String,
  lab: Schema.String,
  tier: Schema.Literals(["frontier", "workhorse", "fast"]),
  verdict: Schema.Literals(["adopt_now", "canary", "ignore"]),
  evidenceSummary: Schema.String,
  scores: ScoreSetSchema,
  efforts: Schema.Array(EffortEvidenceSchema),
});

const ResearchReportSchema = Schema.Struct({
  summary: Schema.String,
  proposals: Schema.Array(ModelProposalSchema),
});

// The benchmark file keys evidence by effort and omits unpublished values.
function toBenchmarkEntry({ efforts, ...proposal }) {
  if (efforts.length === 0) return proposal;
  return {
    ...proposal,
    efforts: Object.fromEntries(
      efforts.map(({ effort, aaIndex, outputTokensK, costUsd }) => [
        effort,
        {
          aaIndex,
          ...(outputTokensK === null ? {} : { outputTokensK }),
          ...(costUsd === null ? {} : { costUsd }),
        },
      ]),
    ),
  };
}

const PersistResultSchema = Schema.Struct({
  updatedAt: Schema.String,
  updated: Schema.Array(
    Schema.Struct({
      slug: Schema.String,
      status: Schema.String,
    }),
  ),
});

const PayloadSchema = Schema.Struct({
  scheduledAt: Schema.optional(Schema.String),
  force: Schema.optional(Schema.Boolean),
  project: Schema.optional(Schema.String),
});

const DEFAULT_SCRATCH_PROJECT = path.join(
  process.env.T3CODE_HOME || path.join(os.homedir(), ".t3"),
  "scratch",
);

workflow(
  "model-radar",
  {
    version: 1,
    payload: PayloadSchema,
    triggers: [every("24 hours")],
  },
  Effect.fn(function* (input) {
    yield* title("Model Radar: new models and benchmarks");
    yield* tags(["model-radar", "benchmarks"]);

    const scan = yield* step(
      "scan-catalog",
      { returns: RadarScanSchema },
      Effect.sync(() => scanModelRadar()),
    );

    if (!scan.hasNewModels && !scan.staleBenchmarks && !input.force) {
      return yield* skip(
        `No new models and benchmarks are fresh (age=${scan.benchmarkAgeDays}d, catalog=${scan.liveCatalogCount}).`,
      );
    }

    const plan = yield* step(
      "choose-researcher",
      {
        returns: Schema.Struct({
          instanceId: Schema.String,
          model: Schema.String,
          label: Schema.String,
          options: Schema.Array(Schema.Struct({ id: Schema.String, value: Schema.String })),
        }),
      },
      Effect.sync(() => {
        const routing = buildRoutingPlan({
          task: "Evaluate public benchmark releases for newly available models",
          taskType: "architecture_reasoning",
          mode: "audit",
        });
        const best = routing.planner[0];
        if (!best) {
          throw new Error("No ready models available to run benchmark research.");
        }
        return {
          instanceId: best.instanceId,
          model: best.model,
          label: best.label,
          options: Array.isArray(best.options) ? best.options : [],
        };
      }),
    );

    const modelList =
      scan.newModels.length > 0
        ? scan.newModels
            .map((m) => `- ${m.slug} (${m.instanceId}, template=${m.templateUsed ?? "none"})`)
            .join("\n")
        : "- No new slugs; check for updated public benchmark scores across active models.";

    const research = yield* agent.try("research-benchmarks", {
      project: input.project ?? DEFAULT_SCRATCH_PROJECT,
      title: "Model Radar: benchmark research",
      interactionMode: "plan",
      model: {
        instanceId: plan.instanceId,
        model: plan.model,
        ...(plan.options.length > 0 ? { options: plan.options } : {}),
      },
      returns: ResearchReportSchema,
      brief: [
        "Research public, verifiable benchmarks (do NOT invent numbers) for the following models detected in T3 Code:",
        modelList,
        "",
        "Look up Artificial Analysis Intelligence Index v5.1+, FrontierCode 2.0+, Terminal-Bench 4.1+, WebDev Arena Elo, AutomationBench 1.5+, and API pricing per 1M tokens.",
        "For every reasoning effort with a published result, also record its Artificial Analysis index, output tokens per task (thousands), and cost per task (USD). Model pages list them at artificialanalysis.ai/models/<slug>. Use null for a missing token count or cost, and an empty efforts array when nothing is published.",
        "Apply the adoption policy:",
        "- adopt_now: beats the current role champion by >= +2.5 pts, or ties (>= -1.0 pt) with >= 30% lower cost/burn.",
        "- canary: incomplete data or near-tie without clear cost advantage (trial for 5 runs).",
        "- ignore: dominated without cost or quota advantage.",
        "",
        "Return { summary, proposals: [{ slug, label, lab, tier, verdict, evidenceSummary, scores, efforts: [{ effort, aaIndex, outputTokensK, costUsd }] }] } with 0-100 scores across all 6 use cases.",
      ].join("\n"),
    });

    if (research.outcome !== "done") {
      return yield* stop(`Benchmark research failed: ${research.reason}`);
    }

    const actionable = research.value.proposals.filter((p) => p.verdict !== "ignore");
    if (actionable.length === 0) {
      return {
        scan,
        researcher: plan.label,
        summary: research.value.summary,
        applied: [],
      };
    }

    const decision = yield* ask("approve-adoption", {
      title: `Model Radar: ${actionable.length} proposal(s) ready`,
      data: {
        researcher: plan.label,
        summary: research.value.summary,
        proposals: actionable,
      },
      choices: [
        { value: "apply", description: "Save to model-benchmarks.json as 'active'" },
        { value: "canary", description: "Save as 'canary' for a 5-run validation" },
        { value: "ignore", description: "Discard this update" },
      ],
    });

    if (decision.choice === "ignore") {
      return {
        scan,
        researcher: plan.label,
        summary: research.value.summary,
        applied: [],
        decision: "ignore",
      };
    }

    const statusToWrite = decision.choice === "apply" ? "active" : "canary";
    const persisted = yield* step(
      "persist-benchmarks",
      { returns: PersistResultSchema },
      Effect.sync(() => upsertBenchmarkModels(actionable.map(toBenchmarkEntry), statusToWrite)),
    );

    return {
      scan,
      researcher: plan.label,
      decision: decision.choice,
      persisted,
    };
  }),
);
