import {
  USE_CASES,
  auditTierLimits,
  buildRoutingPlan,
  evaluateVerificationPolicy,
  recordTelemetry,
  rankModelsForUseCase,
  readBenchmarks,
  readLiveProviderState,
  readTelemetry,
  readUserConfig,
  resolveVerificationPolicy,
} from "../src/router-engine.mjs";

const { workflow, step, agent, ask, stop, title, tags } = T3;

const OptionEntrySchema = Schema.Struct({
  id: Schema.String,
  value: Schema.String,
});

const CandidateSchema = Schema.Struct({
  instanceId: Schema.String,
  model: Schema.String,
  label: Schema.String,
  lab: Schema.String,
  pool: Schema.String,
  effort: Schema.String,
  options: Schema.Array(OptionEntrySchema),
  turnBurn: Schema.Number,
  baseCostIndex: Schema.Number,
  benchmarkScore: Schema.Number,
  effectiveBenchmarkScore: Schema.Number,
  efficiencyPenalty: Schema.Number,
  quotaAdjustment: Schema.Number,
  telemetryAdjustment: Schema.Number,
  diversityBonus: Schema.Number,
  totalScore: Schema.Number,
  meetsFloor: Schema.Boolean,
  isNewProvisional: Schema.Boolean,
  reason: Schema.String,
});

const PoolEntrySchema = Schema.Struct({
  name: Schema.String,
  available: Schema.Boolean,
  hasUsageLimits: Schema.Boolean,
  fiveHourUsed: Schema.Number,
  weeklyUsed: Schema.Number,
  usedPercent: Schema.Number,
  fiveHourResetsAt: Schema.NullOr(Schema.String),
  weeklyResetsAt: Schema.NullOr(Schema.String),
  elapsedWeeklyPct: Schema.NullOr(Schema.Number),
  hoursToWeeklyReset: Schema.NullOr(Schema.Number),
  paceDelta: Schema.NullOr(Schema.Number),
});

const VerificationSummarySchema = Schema.Struct({
  decision: Schema.Literals(["skip", "self_check", "cross_family_light", "cross_family_full"]),
  shouldAudit: Schema.Boolean,
  confirmRequired: Schema.Boolean,
  auditTier: Schema.NullOr(Schema.Literals(["light", "full"])),
  policyMode: Schema.String,
  riskLevel: Schema.String,
  scope: Schema.String,
  interactive: Schema.Boolean,
  hasAutomatedChecks: Schema.Boolean,
  explicitAudit: Schema.Boolean,
  implementerConfidence: Schema.Number,
  highConfidence: Schema.Boolean,
  auditorPoolStressed: Schema.Boolean,
  downgradedByStress: Schema.Boolean,
  estimatedAuditBurn: Schema.NullOr(Schema.Number),
  recommendedAuditor: Schema.NullOr(
    Schema.Struct({
      providerInstanceId: Schema.String,
      model: Schema.String,
      label: Schema.String,
      lab: Schema.String,
      pool: Schema.String,
      effort: Schema.String,
      turnBurn: Schema.Number,
      effectiveBenchmarkScore: Schema.Number,
      reason: Schema.String,
    }),
  ),
  confirmPrompt: Schema.NullOr(Schema.String),
  reasons: Schema.Array(Schema.String),
});

const QuotaPlanSchema = Schema.Struct({
  checkedAt: Schema.String,
  budgetProfile: Schema.String,
  detectedTaskType: Schema.String,
  plannerUseCase: Schema.String,
  implUseCase: Schema.String,
  complexity: Schema.optional(Schema.String),
  avgWeeklyUsed: Schema.Number,
  pools: Schema.Array(PoolEntrySchema),
  newModelsDetected: Schema.Array(Schema.String),
  planner: Schema.Array(CandidateSchema),
  implementer: Schema.Array(CandidateSchema),
  auditor: Schema.Array(CandidateSchema),
  quick: Schema.Array(CandidateSchema),
  verification: VerificationSummarySchema,
});

const AuditVerdictSchema = Schema.Struct({
  needsFixes: Schema.Boolean,
  blockingIssues: Schema.String,
  summary: Schema.String,
});

const TelemetryAckSchema = Schema.Struct({
  recorded: Schema.Boolean,
  modelKey: Schema.String,
  useCase: Schema.String,
});

const PayloadSchema = Schema.Struct({
  project: Schema.String,
  task: Schema.String,
  taskType: Schema.optional(
    Schema.Literals(["auto", ...USE_CASES]),
  ),
  mode: Schema.optional(Schema.Literals(["full", "quick", "audit"])),
  budgetProfile: Schema.optional(
    Schema.Literals(["pro_balanced", "pro_saver", "max_plan", "max_quality", "api_budget"]),
  ),
  confirmPlan: Schema.optional(Schema.Boolean),
  verification: Schema.optional(Schema.Literals(["auto", "smart_confirm", "smart", "off", "always"])),
  scope: Schema.optional(Schema.Literals(["auto", "small", "medium", "large"])),
  risk: Schema.optional(Schema.Literals(["auto", "low", "medium", "high", "critical"])),
  interactive: Schema.optional(Schema.Boolean),
});

// delegateTarget is for delegate_task callers; its free-form options are not part of the step schema.
function serializeVerification(verification) {
  if (!verification.recommendedAuditor) return verification;
  const { delegateTarget: _delegateTarget, ...recommendedAuditor } = verification.recommendedAuditor;
  return { ...verification, recommendedAuditor };
}

function serializePlan(plan) {
  const { auditorLight: _auditorLight, ...rest } = plan;
  return {
    ...rest,
    verification: serializeVerification(plan.verification),
    pools: Object.entries(plan.pools).map(([name, pool]) => ({
      name,
      hasUsageLimits: pool.hasUsageLimits !== false,
      available: pool.available,
      fiveHourUsed: pool.fiveHourUsed,
      weeklyUsed: pool.weeklyUsed,
      usedPercent: pool.usedPercent,
      fiveHourResetsAt: pool.fiveHourResetsAt,
      weeklyResetsAt: pool.weeklyResetsAt,
      elapsedWeeklyPct: pool.elapsedWeeklyPct,
      hoursToWeeklyReset: pool.hoursToWeeklyReset,
      paceDelta: pool.paceDelta,
    })),
  };
}

const runWithFallback = Effect.fn(function* (baseStepName, candidates, opts) {
  const errors = [];
  for (let i = 0; i < candidates.length; i += 1) {
    const candidate = candidates[i];
    const result = yield* agent.try(`${baseStepName}-${i}`, {
      ...opts,
      model: {
        instanceId: candidate.instanceId,
        model: candidate.model,
        ...(Array.isArray(candidate.options) && candidate.options.length > 0
          ? { options: candidate.options }
          : {}),
      },
    });
    if (result.outcome === "done") {
      return { value: result.value, thread: result.thread, chosen: candidate };
    }
    errors.push(`${candidate.instanceId}/${candidate.model}@${candidate.effort}: ${result.reason}`);
  }
  return yield* stop(`All candidates failed in "${baseStepName}": ${errors.join(" | ")}`);
});

const ANTI_SYCOPHANCY_RULES = [
  "STRICT ADVERSARIAL AUDIT MODE.",
  "Do NOT praise, validate, or claim something works without verified technical evidence.",
  "Assume bugs, regressions, edge cases, security gaps, or missed requirements exist.",
  "Inspect git status, git diff, and relevant source files, and run checks/tests where applicable.",
  "Report each finding with severity (critical/high/medium/low), exact file:line, root cause, and reproduction/evidence.",
].join("\n");

const DIFF_SCOPED_AUDIT_RULES = [
  "LIGHT DIFF-SCOPED AUDIT MODE. Spend as few tokens as possible.",
  "Inspect ONLY `git diff` and the files it touches. Do not explore the rest of the repository.",
  "Report only real bugs, regressions, missed requirements, or security issues introduced by the diff. Skip style and praise.",
  "Do not re-run full test suites; run a targeted check only when needed to confirm a finding.",
  "Report each finding with severity (critical/high/medium/low), exact file:line, and evidence.",
].join("\n");

function auditRulesFor(auditTier) {
  return auditTier === "full" ? ANTI_SYCOPHANCY_RULES : DIFF_SCOPED_AUDIT_RULES;
}

function getCrossFamilyAuditors(implLab, { budgetProfile, complexity }, auditTier = "light", preferred = null) {
  const config = readUserConfig();
  const benchmarks = readBenchmarks({ configOverride: config });
  const telemetry = readTelemetry();
  const liveState = readLiveProviderState({ configOverride: config });
  const policy = resolveVerificationPolicy(benchmarks, config);
  const rank = (excludeLabs) =>
    rankModelsForUseCase({
      useCase: "debugging_audit",
      role: "auditor",
      liveState,
      benchmarks,
      telemetry,
      config,
      excludeLabs,
      budgetProfile: budgetProfile || config.budgetProfile || "pro_balanced",
      complexity: complexity === "hard" ? "hard" : "normal",
      ...auditTierLimits(policy, auditTier),
    }).ranked;

  const crossFamily = implLab ? rank([implLab]) : [];
  const ranked = crossFamily.length > 0 ? crossFamily : rank([]);
  // Start with the auditor the policy recommended (and the user may have confirmed).
  const isPreferred = (c) =>
    c.instanceId === preferred?.providerInstanceId && c.model === preferred?.model;
  return [...ranked.filter(isPreferred), ...ranked.filter((c) => !isPreferred(c))].slice(0, 6);
}

function evaluateVerification({ input, quotaPlan, mode, role, implUseCase, implementer, verificationMode }) {
  const config = readUserConfig();
  const benchmarks = readBenchmarks({ configOverride: config });
  const verification = serializeVerification(
    evaluateVerificationPolicy({
      task: input.task,
      mode,
      role,
      detectedTaskType: quotaPlan.detectedTaskType,
      implUseCase,
      implementer,
      floor: benchmarks.roleFloors?.[implUseCase] ?? 75,
      liveState: readLiveProviderState({ configOverride: config }),
      benchmarks,
      telemetry: readTelemetry(),
      config,
      budgetProfile: quotaPlan.budgetProfile,
      complexity: quotaPlan.complexity,
      scope: input.scope,
      risk: input.risk,
      interactive: input.interactive,
      verificationMode,
    }),
  );
  if (verificationMode !== "off" || !verification.shouldAudit) return verification;

  // The policy lets audit wording in the task override "off". Here "off" is the user's own choice
  // for this run (payload or plan approval), so it wins.
  return {
    ...verification,
    decision: "self_check",
    shouldAudit: false,
    confirmRequired: false,
    auditTier: null,
    estimatedAuditBurn: null,
    recommendedAuditor: null,
    confirmPrompt: null,
    reasons: ["Cross-family audit declined for this run."],
  };
}

function describeAuditChoice(tier, verification) {
  const auditor = verification.recommendedAuditor;
  const what =
    tier === "light"
      ? "Light audit: diff-only, effort capped low (minimal quota)"
      : "Full audit: deep adversarial review (higher quota)";
  return tier === verification.auditTier && auditor
    ? `${what} — recommended: ${auditor.label} @ ${auditor.effort} (~${auditor.turnBurn}x burn)`
    : what;
}

function verificationAskData(verification) {
  const auditor = verification.recommendedAuditor;
  return {
    recommendation: verification.confirmPrompt ?? verification.decision,
    reasons: verification.reasons,
    riskLevel: verification.riskLevel,
    scope: verification.scope,
    recommendedAuditor: auditor ? `${auditor.label} @ ${auditor.effort} (${auditor.pool})` : "none",
    estimatedAuditBurn: verification.estimatedAuditBurn,
  };
}

workflow(
  "tri-model-delivery",
  { version: 2, payload: PayloadSchema },
  Effect.fn(function* (input) {
    const mode = input.mode ?? "full";
    const budgetProfile = input.budgetProfile;
    const requestedTaskType = input.taskType ?? "auto";
    const shouldConfirmPlan = input.confirmPlan ?? mode === "full";
    const verificationMode =
      input.verification && input.verification !== "auto" ? input.verification : null;
    const shortTask = input.task.replace(/\s+/g, " ").trim().slice(0, 72);

    const quotaPlan = yield* step(
      "choose-models-by-quota",
      { returns: QuotaPlanSchema },
      Effect.sync(() =>
        serializePlan(
          buildRoutingPlan({
            task: input.task,
            taskType: requestedTaskType,
            mode,
            budgetProfile,
            role: mode === "quick" ? "quick" : "implementer",
            scope: input.scope,
            risk: input.risk,
            interactive: input.interactive,
            verificationMode,
          }),
        ),
      ),
    );

    yield* title(`Tri-model [${mode}/${quotaPlan.budgetProfile}/${quotaPlan.detectedTaskType}]: ${shortTask}`);
    yield* tags(["tri-model", mode, quotaPlan.budgetProfile, quotaPlan.detectedTaskType]);

    if (mode === "audit") {
      const auditRun = yield* runWithFallback("audit-primary", quotaPlan.auditor, {
        project: input.project,
        title: `Audit: ${shortTask}`,
        interactionMode: "plan",
        brief: [
          ANTI_SYCOPHANCY_RULES,
          "",
          "First read AGENTS.md, CLAUDE.md, or README.md if present in the repository.",
          `Detected task type: ${quotaPlan.detectedTaskType}.`,
          `Audit goal: ${input.task}`,
          "",
          "Do not edit files. Return concrete findings ordered by severity.",
        ].join("\n"),
      });

      const synthesisCandidates = quotaPlan.planner.filter((c) => c.lab !== auditRun.chosen.lab);
      const synthesisPool = synthesisCandidates.length > 0 ? synthesisCandidates : quotaPlan.planner;

      const synthesis = yield* runWithFallback("audit-synthesis", synthesisPool, {
        project: input.project,
        title: `Audit synthesis: ${shortTask}`,
        interactionMode: "plan",
        brief: [
          "Act as a pragmatic principal architect.",
          `Original task: ${input.task}`,
          "",
          `Adversarial report (${auditRun.chosen.label}):`,
          auditRun.value,
          "",
          "Do not edit files. Separate verified high-impact issues from noise and deliver an ordered action plan.",
        ].join("\n"),
      });

      yield* step(
        "record-telemetry-audit",
        { returns: TelemetryAckSchema },
        Effect.sync(() => {
          const res = recordTelemetry({
            instanceId: auditRun.chosen.instanceId,
            model: auditRun.chosen.model,
            useCase: "debugging_audit",
            role: "auditor",
            success: true,
            reason: auditRun.chosen.reason,
          });
          return { recorded: res.recorded, modelKey: res.modelKey, useCase: res.useCase };
        }),
      );

      return {
        mode,
        detectedTaskType: quotaPlan.detectedTaskType,
        newModelsDetected: quotaPlan.newModelsDetected,
        quotas: quotaPlan.pools,
        modelsUsed: { auditor: auditRun.chosen, planner: synthesis.chosen },
        auditReport: auditRun.value,
        architectSynthesis: synthesis.value,
      };
    }

    if (mode === "quick") {
      const execRun = yield* runWithFallback("quick-implement", quotaPlan.quick, {
        project: input.project,
        title: `Quick: ${shortTask}`,
        brief: [
          "Read AGENTS.md, CLAUDE.md, or README.md if present before editing.",
          `Task: ${input.task}`,
          "",
          "Keep changes minimal and clean, run relevant checks/tests, and report exact files changed and command outputs.",
        ].join("\n"),
      });

      const verification = yield* step(
        "evaluate-verification-quick",
        { returns: VerificationSummarySchema },
        Effect.sync(() =>
          evaluateVerification({
            input,
            quotaPlan,
            mode,
            role: "quick",
            implUseCase: "fast_iteration",
            implementer: execRun.chosen,
            verificationMode,
          }),
        ),
      );

      let runAudit = verification.shouldAudit;
      if (verification.confirmRequired) {
        const decision = yield* ask("confirm-quick-audit", {
          title: "Spend quota on a cross-family audit?",
          data: verificationAskData(verification),
          choices: [
            {
              value: "run_audit",
              description: describeAuditChoice(verification.auditTier, verification),
            },
            { value: "skip_audit", description: "Finish without a cross-family audit (save quota)" },
          ],
        });
        runAudit = decision.choice === "run_audit";
      }

      let auditRun = null;
      if (runAudit) {
        const auditTier = verification.auditTier ?? "light";
        const auditors = yield* step(
          "pick-cross-family-auditor-quick",
          { returns: Schema.Array(CandidateSchema) },
          Effect.sync(() =>
            getCrossFamilyAuditors(
              execRun.chosen.lab,
              quotaPlan,
              auditTier,
              verification.recommendedAuditor,
            ),
          ),
        );

        auditRun = yield* runWithFallback("quick-audit", auditors, {
          project: input.project,
          title: `Quick audit (${auditTier}): ${shortTask}`,
          interactionMode: "plan",
          returns: AuditVerdictSchema,
          brief: [
            auditRulesFor(auditTier),
            "",
            `Original task: ${input.task}`,
            `Implementer summary (${execRun.chosen.label}):`,
            execRun.value,
            "",
            "Return { needsFixes, blockingIssues, summary }.",
          ].join("\n"),
        });
      }

      yield* step(
        "record-telemetry-quick",
        { returns: TelemetryAckSchema },
        Effect.sync(() => {
          const res = recordTelemetry({
            instanceId: execRun.chosen.instanceId,
            model: execRun.chosen.model,
            useCase: "fast_iteration",
            role: "quick",
            complexity: quotaPlan.complexity,
            success: true,
            ...(auditRun ? { auditClean: !auditRun.value.needsFixes } : {}),
            reason: execRun.chosen.reason,
          });
          return { recorded: res.recorded, modelKey: res.modelKey, useCase: res.useCase };
        }),
      );

      let fixSummary = "";
      if (auditRun?.value.needsFixes) {
        const fixRun = yield* agent.try("quick-fix", {
          thread: execRun.thread,
          brief: [
            "Fix only the blocking findings identified by the audit, re-run checks/tests, and summarize the evidence:",
            auditRun.value.blockingIssues,
          ].join("\n\n"),
        });
        fixSummary =
          fixRun.outcome === "done"
            ? fixRun.value
            : `Could not complete quick-fix automatically: ${fixRun.reason}`;
      }

      return {
        mode,
        detectedTaskType: quotaPlan.detectedTaskType,
        newModelsDetected: quotaPlan.newModelsDetected,
        quotas: quotaPlan.pools,
        modelsUsed: { implementer: execRun.chosen, auditor: auditRun?.chosen ?? null },
        implementation: execRun.value,
        verification,
        audit: auditRun?.value ?? null,
        fixSummary,
      };
    }

    const planRun = yield* runWithFallback("plan-architecture", quotaPlan.planner, {
      project: input.project,
      title: `Plan (${quotaPlan.detectedTaskType}): ${shortTask}`,
      interactionMode: "plan",
      brief: [
        "Act as a pragmatic principal architect.",
        "Read AGENTS.md, CLAUDE.md, or README.md and relevant source files before proposing changes.",
        `Classified task type: ${quotaPlan.detectedTaskType}.`,
        `Task: ${input.task}`,
        "",
        "Do not edit files yet. Provide a concrete plan with:",
        "1. Verified context and key design decisions (including better alternatives if any).",
        "2. Exact files to create or modify.",
        "3. Bounded implementation steps and clear acceptance criteria.",
        "4. Exact verification commands and risks to watch.",
      ].join("\n"),
    });

    let currentPlan = planRun.value;
    let approved = !shouldConfirmPlan;
    let approvalAuditMode = null;
    const nextImpl = quotaPlan.implementer[0];
    const nextImplText = nextImpl
      ? `${nextImpl.label} @ ${nextImpl.effort} (burn=${nextImpl.turnBurn}x)`
      : "best available model";

    for (let round = 0; shouldConfirmPlan && !approved && round < 3; round += 1) {
      const decision = yield* ask(`approve-plan-${round}`, {
        title: "Approve plan before implementation",
        data: {
          budgetProfile: quotaPlan.budgetProfile,
          taskType: quotaPlan.detectedTaskType,
          planner: `${planRun.chosen.label} @ ${planRun.chosen.effort} (burn=${planRun.chosen.turnBurn}x | ${planRun.chosen.reason})`,
          nextImplementer: nextImpl
            ? `${nextImpl.label} @ ${nextImpl.effort} (burn=${nextImpl.turnBurn}x | ${nextImpl.reason})`
            : "auto",
          newModelsDetected: quotaPlan.newModelsDetected,
          verificationPreview: {
            decision: quotaPlan.verification.decision,
            riskLevel: quotaPlan.verification.riskLevel,
            scope: quotaPlan.verification.scope,
            estimatedAuditBurn: quotaPlan.verification.estimatedAuditBurn,
            reasons: quotaPlan.verification.reasons,
          },
          planPreview: currentPlan.slice(0, 1200),
          round: round + 1,
        },
        choices: [
          {
            value: "approve",
            description: `Implement with ${nextImplText} and follow the smart verification policy`,
          },
          {
            value: "approve_no_audit",
            description: `Implement with ${nextImplText} without a cross-family audit (save quota)`,
          },
          {
            value: "approve_with_audit",
            description: `Implement with ${nextImplText} and run a cross-family audit automatically`,
          },
          {
            value: "revise",
            description: `Ask ${planRun.chosen.label} to revise the plan`,
            requireReason: true,
          },
          {
            value: "cancel",
            description: "Stop workflow here",
          },
        ],
      });

      if (decision.choice === "cancel") {
        return yield* stop("Cancelled by user after reviewing the plan.");
      }

      if (["approve", "approve_no_audit", "approve_with_audit"].includes(decision.choice)) {
        if (decision.choice === "approve_no_audit") approvalAuditMode = "off";
        if (decision.choice === "approve_with_audit") approvalAuditMode = "always";
        approved = true;
        break;
      }

      if (round >= 2) {
        return yield* stop("Reached limit of 2 plan revision rounds.");
      }

      const revised = yield* agent.try(`revise-plan-${round}`, {
        thread: planRun.thread,
        brief: [
          "Revise the plan without editing files yet, addressing these user comments:",
          decision.reason ?? "",
        ].join("\n\n"),
      });

      if (revised.outcome !== "done") {
        return yield* stop(`Failed to revise plan: ${revised.reason}`);
      }
      currentPlan = revised.value;
    }

    const implRun = yield* runWithFallback("implement-plan", quotaPlan.implementer, {
      project: input.project,
      title: `Implement (${quotaPlan.detectedTaskType}): ${shortTask}`,
      brief: [
        "Implement the approved plan below cleanly and completely.",
        "Follow AGENTS.md, CLAUDE.md, or README.md conventions. Avoid unnecessary refactors unless blocked by a real technical issue.",
        "",
        `Original task: ${input.task}`,
        "",
        "Approved plan:",
        currentPlan,
        "",
        "When done, run relevant build/test/verification commands and report modified files, exact command results, and any remaining items.",
      ].join("\n"),
    });

    const verification = yield* step(
      "evaluate-verification",
      { returns: VerificationSummarySchema },
      Effect.sync(() =>
        evaluateVerification({
          input,
          quotaPlan,
          mode,
          role: "implementer",
          implUseCase: quotaPlan.implUseCase,
          implementer: implRun.chosen,
          verificationMode: approvalAuditMode ?? verificationMode,
        }),
      ),
    );

    let selectedAuditTier = verification.shouldAudit ? (verification.auditTier ?? "light") : null;
    let auditSkipReason = verification.shouldAudit ? "" : verification.reasons.join(" ");
    if (verification.confirmRequired) {
      const tiers = selectedAuditTier === "full" ? ["full", "light"] : ["light", "full"];
      const decision = yield* ask("confirm-audit", {
        title: "Spend quota on a cross-family audit?",
        data: verificationAskData(verification),
        choices: [
          ...tiers.map((tier) => ({
            value: `run_${tier}_audit`,
            description: describeAuditChoice(tier, verification),
          })),
          { value: "skip_audit", description: "Finish without a cross-family audit (save quota)" },
        ],
      });
      if (decision.choice === "run_light_audit") selectedAuditTier = "light";
      else if (decision.choice === "run_full_audit") selectedAuditTier = "full";
      else {
        selectedAuditTier = null;
        auditSkipReason = "Skipped by user at confirmation.";
      }
    }

    let auditRun = null;
    if (selectedAuditTier) {
      const auditors = yield* step(
        "pick-cross-family-auditor",
        { returns: Schema.Array(CandidateSchema) },
        Effect.sync(() =>
          getCrossFamilyAuditors(
            implRun.chosen.lab,
            quotaPlan,
            selectedAuditTier,
            verification.recommendedAuditor,
          ),
        ),
      );

      auditRun = yield* runWithFallback("audit-adversarial", auditors, {
        project: input.project,
        title: `Audit (${selectedAuditTier}): ${shortTask}`,
        interactionMode: "plan",
        returns: AuditVerdictSchema,
        brief: [
          auditRulesFor(selectedAuditTier),
          "",
          `Original task: ${input.task}`,
          "Approved plan:",
          currentPlan,
          "",
          `Implementer report (${implRun.chosen.label}):`,
          implRun.value,
          "",
          "Inspect git diff and modified files. Return { needsFixes, blockingIssues, summary }.",
        ].join("\n"),
      });
    }

    yield* step(
      "record-telemetry-impl",
      { returns: TelemetryAckSchema },
      Effect.sync(() => {
        const res = recordTelemetry({
          instanceId: implRun.chosen.instanceId,
          model: implRun.chosen.model,
          useCase: quotaPlan.implUseCase,
          role: "implementer",
          complexity: quotaPlan.complexity,
          success: true,
          ...(auditRun ? { auditClean: !auditRun.value.needsFixes } : {}),
          reason: implRun.chosen.reason,
        });
        return { recorded: res.recorded, modelKey: res.modelKey, useCase: res.useCase };
      }),
    );

    let fixSummary = "";
    if (auditRun?.value.needsFixes) {
      const fixRun = yield* agent.try("fix-blocking-issues", {
        thread: implRun.thread,
        brief: [
          "The cross-family audit found blocking issues. Fix root causes cleanly, re-run verification commands, and report real evidence:",
          auditRun.value.blockingIssues,
        ].join("\n\n"),
      });
      fixSummary =
        fixRun.outcome === "done"
          ? fixRun.value
          : `Could not complete fix-blocking-issues: ${fixRun.reason}`;
    }

    const auditSection = auditRun
      ? [
          `Auditor (${auditRun.chosen.label} @ ${auditRun.chosen.effort}, tier=${selectedAuditTier}, burn=${auditRun.chosen.turnBurn}x, cross-family=${auditRun.chosen.lab !== implRun.chosen.lab}) — needsFixes=${auditRun.value.needsFixes}:`,
          auditRun.value.summary,
          auditRun.value.blockingIssues ? `Blocking issues:\n${auditRun.value.blockingIssues}` : "",
        ]
      : [
          `Cross-family audit: not run (${verification.decision}). Reason: ${auditSkipReason}`,
          "State plainly that no independent audit was performed.",
        ];

    const closingRun = yield* agent.try("closing-summary", {
      thread: planRun.thread,
      brief: [
        "Close the delivery with a concise, factual summary (no filler).",
        "Do not edit files. Summarize what shipped, what the audit found (or why it was skipped), verification results, and next steps.",
        "",
        `Profile: ${quotaPlan.budgetProfile} | Task type: ${quotaPlan.detectedTaskType}`,
        `Planner: ${planRun.chosen.label} @ ${planRun.chosen.effort} (burn=${planRun.chosen.turnBurn}x | ${planRun.chosen.reason})`,
        `Implementer: ${implRun.chosen.label} @ ${implRun.chosen.effort} (burn=${implRun.chosen.turnBurn}x | ${implRun.chosen.reason})`,
        implRun.value,
        "",
        ...auditSection,
        fixSummary ? `Fixes applied:\n${fixSummary}` : "",
      ]
        .filter(Boolean)
        .join("\n\n"),
    });

    return {
      mode,
      detectedTaskType: quotaPlan.detectedTaskType,
      newModelsDetected: quotaPlan.newModelsDetected,
      quotas: quotaPlan.pools,
      modelsUsed: {
        planner: planRun.chosen,
        implementer: implRun.chosen,
        auditor: auditRun?.chosen ?? null,
      },
      verification,
      audit: auditRun?.value ?? null,
      fixSummary,
      closing:
        closingRun.outcome === "done"
          ? closingRun.value
          : `Closing summary unavailable (${closingRun.reason}).`,
    };
  }),
);
