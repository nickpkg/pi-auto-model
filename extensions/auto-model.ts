import type {
	BeforeAgentStartEvent,
	AgentSettledEvent,
	MessageEndEvent,
	MessageUpdateEvent,
	ToolExecutionEndEvent,
	ToolExecutionStartEvent,
	ToolCallEvent,
	ContextEvent,
	ExtensionAPI,
	ExtensionContext,
	ModelRoute,
	ModelRouteRequest,
	SessionShutdownEvent,
	SessionBeforeForkEvent,
	SessionBeforeSwitchEvent,
	SessionCompactEvent,
	SessionStartEvent,
} from "@earendil-works/pi-coding-agent";
import { isContextOverflow, type AssistantMessage, type Model } from "@earendil-works/pi-ai";
import { randomUUID } from "node:crypto";
import { join } from "node:path";
import { homedir } from "node:os";
import {
	probeContextCapabilities,
	probePiCapabilities,
	contextHasProjectTrust,
	contextHasContextUsage,
} from "../src/pi/capability-probe.ts";
import {
	stripPrefixFromLastUserMessage,
	type PendingStreamRequest,
} from "../src/pi/stream-proxy.ts";
import {
	handleModelSelect,
	settlePendingActivation,
	setActivation,
	stateForContext,
} from "../src/pi/activation.ts";
import { handleBeforeCompact } from "../src/pi/compaction.ts";
import { classifyToolFailure } from "../src/task/tool-failure.ts";
import { handleBeforeFork, handleSessionStart } from "../src/pi/fork.ts";
import {
	formatCandidateFailure,
	resolvePiCandidates,
} from "../src/pi/registry-adapter.ts";
import { RuntimeStateStore } from "../src/pi/runtime-store.ts";
import { planRoute, hardConstraintFailure, isInPool } from "../src/routing/route-planner.ts";
import { requestContextTokens } from "../src/pi/request-context.ts";
import { chooseFailoverTarget } from "../src/routing/failover.ts";
import {
	effectiveRules,
	filterTargetsByRule,
	hasRuleFilters,
	matchRule,
	preferredTargetIds,
	traceRules,
	type RoutingRule,
	type RuleFacts,
} from "../src/routing/rules.ts";
import { coldCacheReason } from "../src/routing/cache-state.ts";
import { chooseThinkingLevel } from "../src/routing/thinking-router.ts";
import { CircuitBreaker } from "../src/health/circuit-breaker.ts";
import { DEFAULT_CONFIG, type AutoModelConfig } from "../src/config/defaults.ts";
import { loadConfig, mergeConfig, saveConfigPolicy } from "../src/config/loader.ts";
import { appendDecision } from "../src/storage/jsonl.ts";
import {
	BudgetLedger,
	estimateCost,
	type BudgetConfig,
	type BudgetReservation,
} from "../src/budget/budget.ts";
import { analyzeTask } from "../src/task/local-analyzer.ts";
import { refineWithClassifier, shouldClassify } from "../src/task/classifier.ts";
import { parsePrefixPin, modeToMinimumTier } from "../src/task/prefix-parser.ts";
import {
	compatibilityAction,
	stripThinkingForRequest,
} from "../src/compat/guard.ts";
import {
	modelTargetId,
	type AfterProviderResponseEvent,
	type ModelSelectEvent,
	type ProviderQuotaObservation,
	type SessionRuntimeState,
	type RoutePlan,
	type RouteTarget,
} from "../src/types.ts";
import { buildFallbackPending } from "../src/pi/failsafe.ts";
import {
	registerAutoModelCommand,
	registerUnavailableAutoModelCommand,
} from "../src/ui/commands.ts";
import { RouteMetrics } from "../src/metrics/route-metrics.ts";
import { percentile } from "../src/metrics/route-metrics.ts";
import {
	buildProviderQuotaSignals,
	isProviderQuotaBlocked,
} from "../src/quota/uvi.ts";
import { QuotaAdapterRegistry } from "../src/quota/adapters.ts";
import {
	AUTO_MODEL_MAX_TOKENS,
	isAutoModel,
	AUTO_MODEL_ID,
	AUTO_MODEL_PROVIDER,
	registerAutoModel,
} from "../src/pi/auto-model.ts";
import { clearAutoModelStatus, updateAutoModelStatus } from "../src/ui/status.ts";
import { UnifiedEventStore } from "../src/observability/event-store.ts";
import { QualityLearning } from "../src/routing/quality-learning.ts";
import { classifyDetailedError } from "../src/health/provider-errors.ts";
import { deriveCapabilityPrior, tierRank } from "../src/models/capability.ts";
import {
	DEFAULT_LITELLM_REFRESH_HOURS,
	DEFAULT_LITELLM_URL,
	fetchLiteLLMPrices,
	isPriceCacheStale,
	loadPriceCache,
	savePriceCache,
	type PriceCatalogSnapshot,
} from "../src/pricing/litellm-fetch.ts";
import {
	resolveModelPrice,
	type ResolvedModelPrice,
} from "../src/pricing/price-catalog.ts";

/** One routed request that Pi has not finished yet; settled by message_end. */
interface InflightAttempt {
	attemptId: string;
	requestId: string;
	target: RouteTarget;
	startedAt: number;
	reservation?: BudgetReservation;
	probing: boolean;
	status?: number;
	firstOutputAt?: number;
	/** Quota headers of this response only; another provider's headers must never reach it. */
	quota?: ProviderQuotaObservation;
	estimateUsd: number;
}

/**
 * Result of the normal routing pipeline in before_agent_start.
 * - `routed`: a pending stream plan was set and session state applied.
 * - `blocked`: the user's configuration intentionally stopped the request
 *   (budget block). Callers must NOT override this with a fallback.
 * - `failed`: routing could not produce a plan; callers should degrade to
 *   the fail-safe fallback so the user's request still succeeds.
 */
type AutoRouteOutcome =
	| { status: "routed"; plan?: RoutePlan; ruleTrace?: string[] }
	| { status: "blocked" }
	| { status: "failed" };

function errorMessage(error: unknown): string {
	return error instanceof Error ? error.message : String(error);
}

/**
 * Safely delivers a Pi UI notification. A notification failure must never
 * propagate back into Pi's event loop, so all internal notifies go through
 * this helper.
 */
function notifySafe(ctx: ExtensionContext, message: string, level: "info" | "warning" | "error" = "warning"): void {
	try {
		ctx.ui.notify(message, level);
	} catch {
		// Intentional: never let our own diagnostics break the user flow.
	}
}

/**
 * Safely returns the current context token count.
 * Returns 0 when the Pi runtime does not expose `getContextUsage()`.
 */
function contextTokensOf(ctx: ExtensionContext): number {
	if (!contextHasContextUsage(ctx)) return 0;
	return ctx.getContextUsage()?.tokens ?? 0;
}

function currentRouteId(state: SessionRuntimeState, ctx: ExtensionContext): string | undefined {
	if (ctx.model && !isAutoModel(ctx.model)) return modelTargetId(ctx.model);
	const route = state.sessionRoute;
	return route.provider && route.provider !== AUTO_MODEL_PROVIDER && route.modelId
		? `${route.provider}/${route.modelId}` : undefined;
}

function mergeQuotaObservation(
	current: ProviderQuotaObservation | undefined,
	next: ProviderQuotaObservation,
): ProviderQuotaObservation {
	return {
		uvi: Math.max(current?.uvi ?? 0, next.uvi ?? 0) || undefined,
		retryAt: Math.max(current?.retryAt ?? 0, next.retryAt ?? 0) || undefined,
		source: next.source,
	};
}

function notifyAfterModelSelection(
	ctx: ExtensionContext,
	message: string,
): void {
	setTimeout(() => notifySafe(ctx, message, "info"), 0);
}

function safeHandler<E>(
	name: string,
	handler: (event: E, ctx: ExtensionContext) => Promise<void> | void,
): (event: E, ctx: ExtensionContext) => Promise<void> {
	return async (event, ctx) => {
		try {
			await handler(event, ctx);
		} catch (error) {
			notifySafe(ctx, `Pi Auto Model ${name} failed: ${errorMessage(error)}`, "warning");
		}
	};
}

function latestPromptText(messages: ContextEvent["messages"]): string {
	for (let i = messages.length - 1; i >= 0; i--) {
		const message = messages[i] as { role?: string; content?: unknown } | undefined;
		if (!message || (message.role !== "user" && message.role !== "custom")) continue;
		const content = message.content;
		if (typeof content === "string") return content;
		if (Array.isArray(content)) {
			return content
				.map((part: { type?: string; text?: string } | undefined) => part?.type === "text" ? part.text ?? "" : "")
				.join("\n");
		}
		return "";
	}
	return "";
}

function contextIsCompatible(ctx: ExtensionContext): boolean {
	const probe = probeContextCapabilities(ctx);
	if (!probe.ok) {
		notifySafe(
			ctx,
			`Pi Auto Model disabled: incompatible Pi context (missing ${probe.missing.join(", ")})`,
			"error",
		);
	}
	return probe.ok;
}

export default function autoModel(pi: ExtensionAPI): void {
	const store = new RuntimeStateStore();
	const circuits = new CircuitBreaker();
	const metrics = new RouteMetrics();
	const budgetLedger = new BudgetLedger();
	const quotaAdapters = new QuotaAdapterRegistry();
	const configs = new Map<string, AutoModelConfig>();
	const globalDir = resolveAgentDir();
	const configPath = join(globalDir, "auto-model.json");
	const metricsPath = join(globalDir, "auto-model", "metrics.json");
	const budgetPath = join(globalDir, "auto-model", "budget.json");
	const qualityPath = join(globalDir, "auto-model", "quality.json");
	const pricesPath = join(globalDir, "auto-model", "prices.json");
	const eventsPath = join(globalDir, "auto-model", "events.jsonl");
	const events = new UnifiedEventStore(eventsPath);
	const quality = new QualityLearning();
	const piProbe = probePiCapabilities(pi);

	// ─── Routing state ───────────────────────────────────────────
	// One plan per session prevents forks and parallel SDK sessions from
	// consuming or mutating each other's tool-loop route.
	const pendingStreams = new Map<string, PendingStreamRequest>();
	const routerHealth = new Map<string, { failures: number; bypassUntil?: number }>();
	// Sessions whose current task was intentionally stopped (budget, pin, pool); route() must
	// not replan it into a different decision.
	const blockedRuns = new Set<string>();
	// The request Pi has routed but not yet settled with a message_end, per session.
	const inflight = new Map<string, InflightAttempt>();
	// Rules already reported as unusable, per session, so each is reported once.
	const ignoredRuleNotices = new Map<string, Set<string>>();
	const recordRouterFailure = (sessionId: string): void => {
		const current = routerHealth.get(sessionId) ?? { failures: 0 };
		current.failures++;
		// ponytail: fixed local circuit; make configurable only if real usage needs tuning.
		if (current.failures >= 3) current.bypassUntil = Date.now() + 60_000;
		routerHealth.set(sessionId, current);
	};

	// ─── Price catalog state ─────────────────────────────────────
	// Layered price resolution: user override → LiteLLM cache → Pi
	// registry cost. The cache is loaded from disk once and refreshed in
	// the background; every failure mode falls through to registry prices.
	let priceCache: PriceCatalogSnapshot | undefined;
	let priceCacheLoaded = false;
	let priceRefreshCheckedAt = 0;
	const ensurePriceCache = async (): Promise<void> => {
		if (priceCacheLoaded) return;
		priceCacheLoaded = true;
		priceCache = await loadPriceCache(pricesPath).catch(() => undefined);
	};
	const refreshPriceCache = (config: AutoModelConfig): void => {
		const litellm = config.pricing?.litellm;
		if (litellm?.enabled === false) return;
		const refreshHours = litellm?.refreshHours ?? DEFAULT_LITELLM_REFRESH_HOURS;
		const now = Date.now();
		// In-memory guard so repeated requests never stack fetches.
		if (now < priceRefreshCheckedAt) return;
		priceRefreshCheckedAt = now + Math.max(1, refreshHours) * 3_600_000;
		void ensurePriceCache().then(() => {
			if (!isPriceCacheStale(priceCache, refreshHours, now)) return;
			return fetchLiteLLMPrices(litellm?.url ?? DEFAULT_LITELLM_URL).then(async (snapshot) => {
				priceCache = snapshot;
				await savePriceCache(pricesPath, snapshot).catch(() => undefined);
			});
		}).catch(() => undefined);
	};
	const resolvePrices = (
		config: AutoModelConfig,
		targets: readonly RouteTarget[],
	): Map<string, ResolvedModelPrice> =>
		new Map(targets.map((target) => [
			target.id,
			resolveModelPrice(target.id, target.model, {
				overrides: config.pricing?.overrides,
				catalog: priceCache?.models,
				catalogUpdatedAt: priceCache?.updatedAt,
				costCoef: config.pricing?.costCoef,
			}),
		]));

	// ─── Virtual-model routing ───────────────────────────────────
	// Pi calls route() before every request of the virtual model, after before_agent_start has
	// planned the task. Failover is Pi's own retry: a failed response comes back as reason
	// "retry" with the failed target, and we pick the next ranked target.
	const routeError = (text: string): Error => new Error(`Pi Auto Model: ${text}`);
	const hasBudgetLimits = (budget: BudgetConfig): boolean =>
		[budget.maxUsdPerTask, budget.sessionUsd, budget.dailyUsd, budget.monthlyUsd].some((limit) => limit !== undefined) ||
		Object.values(budget.providers ?? {}).some((limit) => limit.dailyUsd !== undefined || limit.monthlyUsd !== undefined);
	const imagesOf = (messages: readonly unknown[]): BeforeAgentStartEvent["images"] => {
		const last = [...messages].reverse().find((message) => (message as { role?: string }).role === "user") as { content?: unknown } | undefined;
		return Array.isArray(last?.content) ? last.content.filter((part: { type?: string }) => part?.type === "image") : undefined;
	};

	/** Gives up an unsettled attempt. Its reservation stays charged: without a response there is no cost to reconcile. */
	function dropInflight(sessionId: string): void {
		const attempt = inflight.get(sessionId);
		if (!attempt) return;
		inflight.delete(sessionId);
		if (attempt.probing) circuits.releaseProbe(attempt.target.id);
	}

	/** Reserves budget for one request, with the checks every dispatch used to make. Returns true or the reason. */
	async function reserveAttempt(
		state: SessionRuntimeState,
		target: RouteTarget,
		pending: PendingStreamRequest,
		messages: readonly unknown[],
		attemptId: string,
	): Promise<boolean | string> {
		return state.lock.run(async () => {
			const task = state.activeTask;
			if (!task) return "missing active task";
			const config = configs.get(state.sessionId) ?? DEFAULT_CONFIG;
			const inputTokens = Math.max(task.inputTokens ?? 0, requestContextTokens({ messages: messages as never }));
			const profile = { ...pending.profile, constraints: {
				...pending.profile.constraints,
				requiredContextTokens: inputTokens,
				requiredOutputTokens: Math.min(AUTO_MODEL_MAX_TOKENS, target.model.maxTokens),
				requiresVision: pending.profile.constraints.requiresVision || JSON.stringify(messages, (key, value) => key === "data" ? "" : value).includes('"type":"image"'),
			} };
			const failure = hardConstraintFailure(target, profile, inputTokens, { source: config.capabilitySource, overrides: config.benchmarkOverrides });
			if (failure) return failure;
			const prices = resolvePrices(config, pending.targets);
			const estimate = estimateCost(target, inputTokens, profile, prices.get(target.id));
			const limits = { ...config.budget, maxUsdPerTask: config.budget.maxUsdPerTask === undefined
				? undefined : Math.max(0, config.budget.maxUsdPerTask - (task.budgetSpentUsd ?? 0)) };
			const initial = budgetLedger.evaluate(estimate, target.model.provider, limits, Date.now(), state.sessionId);
			if (initial.action === "block" || initial.action === "avoid") return `budget ${initial.action}: ${initial.exceeded.join(", ")}`;
			if (initial.action === "downgrade" && pending.targets.some((candidate) =>
				candidate.id !== target.id && estimateCost(candidate, inputTokens, profile, prices.get(candidate.id)) < estimate)) return "budget requires a cheaper route";
			const at = Date.now();
			const decision = await budgetLedger.reserve(target.model.provider, estimate, limits, at, state.sessionId);
			if (decision.action === "block" || decision.action === "avoid") return `budget reservation ${decision.action}: ${decision.exceeded.join(", ")}`;
			inflight.set(state.sessionId, { attemptId, requestId: task.requestId, target, startedAt: at, probing: false, estimateUsd: estimate,
				reservation: { provider: target.model.provider, estimate, at, sessionId: state.sessionId } });
			task.budgetSpentUsd = (task.budgetSpentUsd ?? 0) + estimate;
			task.attemptCount = (task.attemptCount ?? 0) + 1;
			task.unknownCostAttempts = (task.unknownCostAttempts ?? 0) + 1;
			return true;
		});
	}

	async function routeDirect(request: ModelRouteRequest, ctx: ExtensionContext, state: SessionRuntimeState, config: AutoModelConfig): Promise<ModelRoute> {
		// A direct request has no agent loop, so nothing would settle a per-request reservation.
		if (hasBudgetLimits(config.budget)) {
			throw routeError("direct requests are not available while budget limits are enabled; they cannot be reserved or reconciled. Use a concrete model for this call.");
		}
		const prompt = latestPromptText(request.messages as unknown as ContextEvent["messages"]);
		const outcome = await applyAutoRoute({ prompt, images: imagesOf(request.messages) } as BeforeAgentStartEvent, ctx,
			{ ...state, activeTask: undefined }, config, "direct", false, true, "extension");
		if (outcome.status !== "routed" || !outcome.plan) throw routeError("no eligible model for this direct request.");
		return { model: outcome.plan.target.model, thinkingLevel: outcome.plan.thinking };
	}

	async function routeRequest(request: ModelRouteRequest, ctx: ExtensionContext): Promise<ModelRoute> {
		if (!contextIsCompatible(ctx)) throw routeError("disabled for an incompatible Pi context.");
		const state = stateForContext(store, ctx);
		const sessionId = state.sessionId;
		const config = configs.get(sessionId) ?? DEFAULT_CONFIG;
		if (request.reason === "direct") return routeDirect(request, ctx, state, config);
		// Pi gave up on a request it routed earlier without a response (cancelled before dispatch).
		dropInflight(sessionId);

		let pending = pendingStreams.get(sessionId);
		if (!pending) {
			if (blockedRuns.has(sessionId)) throw routeError("this task was stopped by your routing configuration; see the earlier notice.");
			// No before_agent_start planned this run, e.g. an extension-triggered turn on Pi < 1.4.
			const messages = request.messages as unknown as ContextEvent["messages"];
			await routeRun({ type: "before_agent_start", prompt: latestPromptText(messages), images: imagesOf(request.messages),
				systemPrompt: "", systemPromptOptions: {} } as unknown as BeforeAgentStartEvent, ctx, false);
			pending = pendingStreams.get(sessionId);
			if (!pending) throw routeError(state.activation === "active"
				? "no approved route for this task; see the earlier notice."
				: "not active for this session. Select pi-auto-model/auto to enable it.");
		}
		const task = state.activeTask;
		if (!task) throw routeError("no active task for this request.");
		task.failedTargetIds ??= [];

		let candidates: readonly RouteTarget[] = pending.targets;
		if (request.reason === "retry" && request.failed) {
			const failedId = modelTargetId(request.failed.model);
			const overflow = isContextOverflow(request.failed.message, request.failed.model.contextWindow);
			const aborted = request.failed.message.stopReason === "aborted";
			// A context overflow is the transcript's fault, not the target's: Pi compacts, then the same target runs again.
			if (!overflow && !aborted && !task.failedTargetIds.includes(failedId)) task.failedTargetIds.push(failedId);
			if (task.failedTargetIds.length >= Math.max(1, config.failover.maxAttempts)) {
				throw routeError(`failover attempt limit reached after ${task.failedTargetIds.length} failed target(s).`);
			}
			if (!overflow) {
				const next = chooseFailoverTarget(pending.targets, failedId, task.failedTargetIds, config.aliases);
				candidates = next ? [next, ...pending.targets.filter((target) => target.id !== next.id && !task.failedTargetIds!.includes(target.id))] : [];
			}
		}

		let lastReason = request.reason === "retry"
			? `no other approved target remains after ${request.failed ? modelTargetId(request.failed.model) : "the failed request"}`
			: "no approved target is available";
		for (const target of candidates) {
			if (circuits.isOpen(target.id)) { lastReason = `${target.id} is unavailable (circuit open)`; continue; }
			const probing = circuits.getState(target.id) === "half-open";
			if (probing && !circuits.tryAcquireProbe(target.id)) continue;
			const attemptId = randomUUID();
			let allowed: boolean | string;
			try { allowed = await reserveAttempt(state, target, { ...pending, attemptId }, request.messages, attemptId); }
			catch (error) { allowed = `policy check failed: ${errorMessage(error)}`; }
			if (allowed !== true) {
				if (probing) circuits.releaseProbe(target.id);
				lastReason = typeof allowed === "string" ? `${target.id}: ${allowed}` : `${target.id} was blocked by routing policy`;
				continue;
			}
			const attempt = inflight.get(sessionId);
			if (attempt) attempt.probing = probing;
			task.routeTargetId = target.id;
			task.streamStarted = false;
			pendingStreams.set(sessionId, {
				...pending,
				apisUsed: [...new Set([...pending.apisUsed, target.model.api])],
				targets: [target, ...pending.targets.filter((candidate) => candidate.id !== target.id)],
			});
			state.sessionRoute = {
				provider: target.model.provider, modelId: target.model.id, thinking: pending.thinking,
				apisUsed: [...new Set([...(state.sessionRoute.apisUsed ?? []), target.model.api])],
			};
			state.updatedAt = Date.now();
			return { model: target.model, thinkingLevel: pending.thinking };
		}
		throw routeError(`${lastReason}.`);
	}

	/** Settles the request Pi finished: budget, circuit, quota, metrics and learning for the physical target that answered. */
	async function settleAttempt(state: SessionRuntimeState, attempt: InflightAttempt, message: AssistantMessage): Promise<void> {
		const task = state.activeTask?.requestId === attempt.requestId ? state.activeTask : undefined;
		const { target } = attempt;
		const aborted = message.stopReason === "aborted";
		const success = message.stopReason !== "error" && !aborted;
		const overflow = !success && !aborted && isContextOverflow(message, target.model.contextWindow);
		const errorText = message.errorMessage ?? "";
		const status = attempt.status !== undefined && attempt.status >= 400 ? attempt.status : success ? attempt.status || 200 : 503;
		const classification = classifyDetailedError(status, errorText, task?.streamStarted ?? false);
		const retryable = !success && !aborted && !overflow && !task?.streamStarted && classification.retryable;
		const now = Date.now();
		if (attempt.probing) circuits.releaseProbe(target.id);
		if (success || (!aborted && !overflow && classification.opensCircuit)) circuits.record(target.id, status, now, attempt.quota?.retryAt);
		const usage = message.usage;
		const cost = usage?.cost?.total;
		const knownCost = typeof cost === "number" && Number.isFinite(cost) && cost > 0;
		if (attempt.reservation && knownCost) await budgetLedger.reconcile(attempt.reservation, cost);
		if (!task) return;
		if (attempt.reservation && knownCost) {
			task.budgetSpentUsd = (task.budgetSpentUsd ?? 0) + cost - attempt.reservation.estimate;
			task.unknownCostAttempts = Math.max(0, (task.unknownCostAttempts ?? 0) - 1);
		}
		task.finalAttemptSuccess = success;
		task.finalAttemptAborted = aborted;
		if (success) task.failedTargetIds = [];
		if (!success && !aborted && !overflow) quality.record(target.id, target.model.provider, task.profile?.kinds ?? ["mixed"], false);
		if (usage) {
			metrics.recordActual({ targetId: target.id, estimatedCostUsd: attempt.estimateUsd, actualCostUsd: knownCost ? cost : 0, costKnown: knownCost,
				inputTokens: usage.input ?? 0, outputTokens: usage.output ?? 0,
				cacheReadTokens: usage.cacheRead ?? 0, cacheWriteTokens: usage.cacheWrite ?? 0 });
			events.record({ id: `usage-${attempt.attemptId}`, requestId: attempt.requestId, sessionId: state.sessionId,
				kind: "usage_actual", at: now, targetId: target.id, provider: target.model.provider,
				costUsd: knownCost ? cost : undefined, metadata: { attemptId: attempt.attemptId, estimatedCostUsd: attempt.estimateUsd,
					inputTokens: usage.input, outputTokens: usage.output, cacheReadTokens: usage.cacheRead, cacheWriteTokens: usage.cacheWrite } });
		}
		metrics.record({ targetId: target.id, success, latencyMs: now - attempt.startedAt,
			ttftMs: attempt.firstOutputAt === undefined ? undefined : attempt.firstOutputAt - attempt.startedAt,
			estimatedCostUsd: attempt.estimateUsd, status: attempt.status || undefined, failover: retryable,
			quotaObservation: attempt.quota });
		if (!task.attemptedTargetIds.includes(target.id)) task.attemptedTargetIds.push(target.id);
		state.lastFailedRoute = retryable ? { targetId: target.id, status, at: now, attemptedTargetIds: [...task.attemptedTargetIds] } : undefined;
		events.record({ id: `response-${attempt.attemptId}`, requestId: task.requestId, sessionId: state.sessionId, kind: "provider_response",
			at: now, targetId: target.id, provider: target.model.provider, status: attempt.status || undefined, success, latencyMs: now - attempt.startedAt,
			metadata: { attemptId: attempt.attemptId, retryable, overflow } });
		if (retryable) events.record({ id: `failover-${attempt.attemptId}`, requestId: task.requestId, sessionId: state.sessionId, kind: "failover",
			at: now, targetId: target.id, provider: target.model.provider, status, metadata: { retryable: true, inRequest: false } });
		task.resultRecorded = true;
		void metrics.flush().catch(() => {});
	}

	if (!piProbe.ok) {
		registerUnavailableAutoModelCommand(pi, piProbe.missing);
		return;
	}

	registerAutoModel(pi, (request, ctx) => routeRequest(request, ctx));

	registerAutoModelCommand(
		pi,
		store,
		circuits,
		metrics,
		(ctx) => configs.get(ctx.sessionManager.getSessionId())?.constraints ?? DEFAULT_CONFIG.constraints,
		(ctx) => buildProviderQuotaSignals(
			metrics.providerUsageSnapshot(),
			configs.get(ctx.sessionManager.getSessionId())?.quota ?? DEFAULT_CONFIG.quota,
		),
		(ctx) => ({
			usage: budgetLedger.snapshot(),
			config: configs.get(ctx.sessionManager.getSessionId())?.budget ?? DEFAULT_CONFIG.budget,
		}),
		(ctx) => configs.get(ctx.sessionManager.getSessionId())?.pools ?? DEFAULT_CONFIG.pools,
		(ctx) => events.query({ limit: 10_000 }),
		quality,
		async (format) => {
			const path = join(globalDir, "auto-model", `events-export-${Date.now()}.${format}`);
			await events.exportTo(path, format);
			return path;
		},
		(event) => events.record(event),
		(ctx) => {
			const config = configs.get(ctx.sessionManager.getSessionId()) ?? DEFAULT_CONFIG;
			return resolvePrices(config, resolvePiCandidates(ctx, config.constraints).targets);
		},
		async (prompt, ctx) => {
			const state = stateForContext(store, ctx);
			const config = configs.get(state.sessionId) ?? DEFAULT_CONFIG;
			const outcome = await applyAutoRoute(
				{ prompt } as BeforeAgentStartEvent, ctx, { ...state, activeTask: undefined },
				config, "preview", !state.initialPromptHandled, true,
			);
			const plan = outcome.status === "routed" ? outcome.plan : undefined;
			return plan && { targetId: plan.target.id, thinking: plan.thinking, policy: plan.policy,
				reason: [...plan.reason, ...(config.classifier.enabled ? ["local preview; live classifier may refine this route"] : [])],
				utility: plan.score.utility, ruleTrace: outcome.status === "routed" ? outcome.ruleTrace : undefined };

		},
		(policy) => saveConfigPolicy(configPath, policy),
		(ctx) => {
			const config = configs.get(ctx.sessionManager.getSessionId()) ?? DEFAULT_CONFIG;
			return { rules: effectiveRules(config), diagnostics: config.diagnostics ?? [] };
		},
	);

	pi.on(
		"session_start",
		safeHandler<SessionStartEvent>("session_start", async (_event, ctx) => {
			if (!contextIsCompatible(ctx)) {
				return;
			}
			handleSessionStart(_event, ctx, store);
			await metrics.load(metricsPath);
			await ensurePriceCache();
			await budgetLedger.load(budgetPath);
			const budgetWarning = budgetLedger.takeWarning();
			if (budgetWarning) notifySafe(ctx, budgetWarning, "warning");
			await quality.load(qualityPath);
			await events.load();
			budgetLedger.startSession(ctx.sessionManager.getSessionId());
			const global = await loadConfig(configPath);
			const config = contextHasProjectTrust(ctx) && ctx.isProjectTrusted()
				? mergeConfig(global, await loadConfig(join(ctx.cwd, ".pi", "auto-model.json"), global))
				: global;
			configs.set(ctx.sessionManager.getSessionId(), config);
			metrics.setQuotaWindow(
				config.quota.windowMs,
				new Map(Object.entries(config.quota.providers)
					.filter(([, rule]) => rule.windowMs !== undefined)
					.map(([provider, rule]) => [provider, rule.windowMs!])),
			);
			const state = stateForContext(store, ctx);
			state.routingPolicy = config.policy;
			state.routingPool = config.pool;
			if (config.pool && !config.pools[config.pool]) {
				ctx.ui.notify(`Pi Auto Model: configured pool "${config.pool}" was not found. Using all eligible models.`, "warning");
			}
			if (config.failover.requestTimeoutMs !== undefined || config.failover.firstOutputTimeoutMs !== undefined) {
				ctx.ui.notify("Pi Auto Model: failover.requestTimeoutMs and failover.firstOutputTimeoutMs are not enforced for routed requests. Pi retries a failed request on the next target, but it cannot cancel one that is still running. They still apply to compaction summaries.", "warning");
			}
			if (config.diagnostics?.length) {
				ctx.ui.notify(`Pi Auto Model: ${config.diagnostics.length} configuration issue(s). Run /auto-model doctor for details.`, "warning");
			}
			if (config.enabled) {
				const preserveForkActivation = _event.reason === "fork";
				if (!preserveForkActivation || state.activation === "active") {
					setActivation(state, "active");
				}
				const shouldSelectAuto =
					_event.reason === "startup" ||
					_event.reason === "new" ||
					(_event.reason === "fork" && state.activation === "active");
				if (shouldSelectAuto && !isAutoModel(ctx.model)) {
					const autoModel = ctx.modelRegistry.find(AUTO_MODEL_PROVIDER, AUTO_MODEL_ID);
					if (autoModel) {
						state.inFlightSelfSet++;
						try {
							await pi.setModel(autoModel);
						} finally {
							state.inFlightSelfSet--;
						}
					}
				}
			}
			updateAutoModelStatus(ctx, state);
		}),
	);

	pi.on(
		"model_select",
		safeHandler<ModelSelectEvent>("model_select", (event, ctx) => {
			if (!contextIsCompatible(ctx)) {
				return;
			}
			const state = stateForContext(store, ctx);
			const selection = handleModelSelect(event, state);
			updateAutoModelStatus(ctx, state, event.model);
			if (selection === "manual") {
				notifyAfterModelSelection(
					ctx,
					`Pi Auto Model disabled: manually selected ${event.model.provider}/${event.model.id}. Select pi-auto-model/auto in /model to re-enable it.`,
				);
			} else if (selection === "auto" && event.source !== "restore") {
				notifyAfterModelSelection(ctx, "Pi Auto Model enabled for this session.");
			}
		}),
	);

	// Pi announces a run to extensions only for turns it can describe up front (user prompts, and
	// extension messages on Pi >= 1.4). Every other request is planned by route() from its messages.
	pi.on("before_agent_start", safeHandler<BeforeAgentStartEvent>("before_agent_start", async (event, ctx) => {
		blockedRuns.delete(ctx.sessionManager.getSessionId());
		// Pi >= 1.4 also emits this for idle sendMessage(..., { triggerTurn }) runs:
		// messageType "custom" with `message` and no `prompt`. Route those on the
		// message text as extension turns (no prefix pins, no first-prompt credit).
		const custom = event as { messageType?: string; message?: unknown };
		if (custom.messageType === "custom") {
			const prompt = latestPromptText([custom.message] as ContextEvent["messages"]);
			await routeRun({ ...event, prompt, images: undefined }, ctx, false);
			return;
		}
		await routeRun(event, ctx, true);
	}));

	/** Plans one task and records whether it may run, so route() never replans a blocked one. */
	async function routeRun(event: BeforeAgentStartEvent, ctx: ExtensionContext, fromUserPrompt: boolean): Promise<void> {
		await planRun(event, ctx, fromUserPrompt);
		const sessionId = ctx.sessionManager.getSessionId();
		if (pendingStreams.has(sessionId)) blockedRuns.delete(sessionId);
		else blockedRuns.add(sessionId);
	}

	async function planRun(_event: BeforeAgentStartEvent, ctx: ExtensionContext, fromUserPrompt: boolean): Promise<void> {
		if (!contextIsCompatible(ctx)) {
			return;
		}

		const state = stateForContext(store, ctx);
		const config = configs.get(state.sessionId) ?? DEFAULT_CONFIG;
		const allowPrefix = fromUserPrompt && !state.initialPromptHandled;
		// A new user task must never inherit an earlier task's dispatch permission.
		pendingStreams.delete(state.sessionId);
		if (fromUserPrompt) state.initialPromptHandled = true;
		settleInterruptedTask(ctx, state);
		const budgetWarning = budgetLedger.takeWarning();
		if (budgetWarning) notifySafe(ctx, budgetWarning, "warning");
		settlePendingActivation(state);
		if (state.activation !== "active") {
			return;
		}
		const requestId = randomUUID();
		state.activeTask = { requestId, startedAt: Date.now(), lastActivityAt: Date.now(), phase: "applied",
			attemptedTargetIds: [], budgetSpentUsd: 0, attemptCount: 0, unknownCostAttempts: 0 };
		const health = routerHealth.get(state.sessionId);
		if (health?.bypassUntil && health.bypassUntil > Date.now()) {
			notifySafe(ctx, "Pi Auto Model routing is temporarily bypassed after repeated internal failures.", "warning");
			applyFallbackPlan(_event, ctx, state, config, requestId, allowPrefix);
			return;
		}
		if (health?.bypassUntil) routerHealth.delete(state.sessionId);

		// Internal exceptions may use a constrained fallback; intentional
		// policy stops must never be converted into dispatch permission.
		let outcome: AutoRouteOutcome;
		try {
			outcome = await applyAutoRoute(_event, ctx, state, config, requestId, allowPrefix, false, fromUserPrompt ? "user" : "extension");
		} catch (error) {
			recordRouterFailure(state.sessionId);
			notifySafe(ctx, `Pi Auto Model routing failed (${errorMessage(error)}). Falling back to a working model.`);
			outcome = { status: "failed" };
		}
		if (outcome.status === "routed" || outcome.status === "blocked") {
			if (outcome.status === "blocked" && state.activeTask) state.activeTask.finalAttemptSuccess = false;
			if (outcome.status === "routed") routerHealth.delete(state.sessionId);
			// Routed: session state, budgets and notifications were applied
			// inside applyAutoRoute. Blocked: the user's configuration
			// intentionally stopped this request (budget block); respect it.
			return;
		}
		// A plan may already exist if applyAutoRoute produced one and then
		// threw in a post-plan side effect (bookkeeping, notifications).
		// Keep the valid plan instead of replacing it with the fallback.
		if (pendingStreams.has(state.sessionId)) {
			return;
		}
		// Degrade to a working real model so the request can proceed.
		applyFallbackPlan(_event, ctx, state, config, requestId, allowPrefix);
	}

	// ─── Shared routing pipeline for execution and local previews ───
	async function applyAutoRoute(
		_event: BeforeAgentStartEvent,
		ctx: ExtensionContext,
		state: SessionRuntimeState,
		config: AutoModelConfig,
		requestId: string,
		allowPrefix: boolean,
		preview = false,
		trigger: "user" | "extension" = "user",
	): Promise<AutoRouteOutcome> {
			const activeFailure = state.activeTask?.lastFailure && state.activeTask.routeTargetId
				? {
						targetId: state.activeTask.routeTargetId,
						status: state.activeTask.lastFailure.status,
						attemptedTargetIds: state.activeTask.attemptedTargetIds,
					}
				: undefined;
			const previousFailure = activeFailure ?? state.lastFailedRoute;
			// Parse inline prefix pin (@low/@medium/@high/@ultra/@model:...).
			const prefixPin: ReturnType<typeof parsePrefixPin> = allowPrefix ? parsePrefixPin(_event.prompt) : {
				strippedPrompt: _event.prompt,
			};
			const effectivePrompt = prefixPin.strippedPrompt;
			let classifierCostUsd = 0;
			let classifierAttempts = 0;
			let classifierUnknownCosts = 0;
			let profile = state.activeTask?.profile ?? analyzeTask({
				prompt: effectivePrompt,
				imageCount: _event.images?.length,
				contextTokens: contextTokensOf(ctx),
			});
			if (!preview && shouldClassify(profile, config.classifier.enabled, config.classifier.confidenceThreshold)) {
				try {
					profile = await refineWithClassifier(ctx, profile, _event.prompt, config.classifier.timeoutMs, {
						source: config.capabilitySource,
						overrides: config.benchmarkOverrides,
					}, config.constraints, { ledger: budgetLedger, config: config.budget,
						prices: resolvePrices(config, resolvePiCandidates(ctx, config.constraints).targets),
						onCost: (cost, reconciled) => {
							classifierCostUsd += cost;
							if (reconciled) classifierUnknownCosts--;
							else { classifierAttempts++; classifierUnknownCosts++; }
							if (state.activeTask?.requestId === requestId) {
								state.activeTask.budgetSpentUsd = classifierCostUsd;
								state.activeTask.attemptCount = classifierAttempts;
								state.activeTask.unknownCostAttempts = classifierUnknownCosts;
							}
						} });
				} catch {
					// Classifier failures intentionally fall back without user-facing output.
				}
			}
			if (!preview) events.record({
				id: `request-${requestId}`,
				requestId,
				sessionId: state.sessionId,
				kind: "request",
				at: Date.now(),
				taskKinds: profile.kinds,
				metadata: { complexity: profile.complexity, confidence: profile.confidence },
			});
			const candidateResolution = resolvePiCandidates(ctx, config.constraints);
			// Apply prefix mode filter: restrict to models at or above the
			// indicated capability tier.
			const modeFilteredTargets = prefixPin.mode
				? candidateResolution.targets.filter((target) => {
					const prior = deriveCapabilityPrior(target.model, {
						source: config.capabilitySource,
						overrides: config.benchmarkOverrides,
					});
					return tierRank(prior.overall) >= tierRank(modeToMinimumTier(prefixPin.mode!));
				})
				: candidateResolution.targets;
			// Apply prefix model pin: restrict to the exact target.
			const prefixPinnedTarget = prefixPin.modelTargetId
				? candidateResolution.targets.find((target) => target.id === prefixPin.modelTargetId)
				: undefined;
			const effectiveCandidateTargets = prefixPinnedTarget
				? [prefixPinnedTarget]
				: modeFilteredTargets;
			if ((prefixPin.modelTargetId && !prefixPinnedTarget) || (effectiveCandidateTargets.length === 0 && prefixPin.mode)) {
				const hint = prefixPin.modelTargetId
					? `@model:${prefixPin.modelTargetId}`
					: `@${prefixPin.mode}`;
				notifySafe(
					ctx,
					`Pi Auto Model: prefix pin "${hint}" matched no eligible model. Request blocked.`,
					"warning",
				);
				return { status: "blocked" };
			}
			const poolName = state.manualOverrides.pool ?? config.pool;
			const pool = poolName ? config.pools[poolName] : undefined;
			if (poolName && !pool) return { status: "blocked" };
			const poolAttempts = pool
				? metrics.targetAttempts(
					pool.allocation === "fixed"
						? 24 * 90
						: pool.allocation === "daily"
							? 24
							: pool.windowHours ?? 24,
				)
				: undefined;
			const quotaSignals = buildProviderQuotaSignals(
				metrics.providerUsageSnapshot(),
				config.quota,
			);
			const qualitySignals = new Map(effectiveCandidateTargets.map((target) => [
				target.id,
				quality.signal(target.id, target.model.provider, profile.kinds),
			]));
			const latencyP95Ms = new Map([...metrics.snapshot()].map(([targetId, value]) => [
				targetId,
				percentile(value.latenciesMs ?? [], 0.95),
			]));
			const costMultipliers = new Map(effectiveCandidateTargets.map((target) => [
				target.id,
				metrics.costMultiplier(target.id),
			]));
			// Resolved prices: user overrides → LiteLLM cache → registry cost.
			// Loaded from the local cache file; refreshed in the background.
			await ensurePriceCache();
			refreshPriceCache(config);
			const prices = resolvePrices(config, effectiveCandidateTargets);
			const nonCircuitTargets = effectiveCandidateTargets.filter(
				(target) => !circuits.isOpen(target.id),
			);
			const poolEligibleTargets = pool
				? nonCircuitTargets.filter((target) => {
					const targetPool = pool.targets ?? [];
					const providerPool = pool.providers ?? [];
					return (targetPool.length === 0 || targetPool.some((entry) => entry.id === target.id && entry.weight > 0)) &&
						(providerPool.length === 0 || providerPool.some((entry) => entry.id === target.model.provider && entry.weight > 0));
				})
				: nonCircuitTargets;
			const quotaEligibleTargets = poolEligibleTargets.filter(
				(target) => !isProviderQuotaBlocked(quotaSignals.get(target.model.provider)),
			);
			const poolFallbackTargets = pool?.fallback === "any"
				? nonCircuitTargets.filter((target) => !isProviderQuotaBlocked(quotaSignals.get(target.model.provider)))
				: [];
			const usePoolFallback = Boolean(
				pool &&
				pool.fallback === "any" &&
				(poolEligibleTargets.length === 0 || quotaEligibleTargets.length === 0) &&
				poolFallbackTargets.length > 0,
			);
			const healthyTargets = usePoolFallback
				? poolFallbackTargets
				: quotaEligibleTargets.length > 0
					? quotaEligibleTargets
					: poolEligibleTargets;
			const activePool = usePoolFallback ? undefined : pool;
			if (healthyTargets.length === 0) {
				const failure = candidateResolution.failure;
				if (poolName && pool) {
					notifySafe(ctx, `Pi Auto Model pool "${poolName}" has no eligible target after health, quota, and circuit checks. Request blocked.`, "error");
				} else if (failure) {
					notifySafe(ctx, `${formatCandidateFailure(failure)} Request blocked.`, "error");
				}
				return { status: "blocked" };
			}
			const canUseFailover = Boolean(
				previousFailure &&
				previousFailure.attemptedTargetIds.length < Math.max(1, config.failover.maxAttempts),
			);
			const routeTargets = previousFailure && canUseFailover
				? healthyTargets.filter((target) => !previousFailure.attemptedTargetIds.includes(target.id))
				: healthyTargets;
			if (previousFailure && (!canUseFailover || routeTargets.length === 0)) {
				notifySafe(
					ctx,
					`Pi Auto Model failover budget exhausted after ${previousFailure.attemptedTargetIds.length} attempt(s). Request blocked.`,
					"warning",
				);
				return { status: "blocked" };
			}

			// Once the prompt cache is gone (compaction or idle expiry), staying on
			// the current target no longer saves anything.
			const coldReason = coldCacheReason(state);
			const coldCache = coldReason !== undefined;
			const stickyTargetId = coldCache ? undefined : currentRouteId(state, ctx);
			const capabilityOptions = { source: config.capabilitySource, overrides: config.benchmarkOverrides };
			const rulesDisabled = Boolean(state.manualOverrides.pinnedTargetId || prefixPinnedTarget || prefixPin.mode);
			const rules = rulesDisabled ? [] : effectiveRules(config);
			const ruleFacts: RuleFacts = {
				kinds: profile.kinds,
				complexity: profile.complexity,
				contextTokens: contextTokensOf(ctx),
				hasImages: profile.constraints.requiresVision,
				trigger,
				prompt: effectivePrompt,
			};
			const matchedRule = matchRule(rules, ruleFacts);
			let activeRule: RoutingRule | undefined = matchedRule;
			let ruleTargets = matchedRule && hasRuleFilters(matchedRule)
				? filterTargetsByRule(routeTargets, matchedRule, capabilityOptions)
				: routeTargets;
			const planDefault = (targets: readonly RouteTarget[], rule: RoutingRule | undefined) => planRoute({
				outputTokenLimit: AUTO_MODEL_MAX_TOKENS,
				targets,
				profile,
				currentTargetId: stickyTargetId,
				contextTokens: contextTokensOf(ctx),
				policy: rule?.then.policy ?? state.manualOverrides.policy ?? config.policy,
				quota: quotaSignals,
				pool: activePool,
				poolAttempts,
				latencyP95Ms,
				quality: qualitySignals,
				costMultipliers,
				prices,
				cacheAware: !coldCache && config.cacheAware?.enabled !== false,
				costQualityFloor: config.costPolicy?.qualityFloor,
				costStickinessTolerance: config.costPolicy?.stickinessTolerance,
				capabilityOptions,
				preferredTargetIds: preferredTargetIds(targets, rule),
			});
			let defaultPlan = ruleTargets.length > 0 ? planDefault(ruleTargets, activeRule) : undefined;
			let ignoredRule: RoutingRule | undefined;
			if (!defaultPlan && matchedRule && ruleTargets !== routeTargets) {
				// A rule narrows the choice but must never be the reason a request is blocked.
				ignoredRule = matchedRule;
				activeRule = undefined;
				ruleTargets = routeTargets;
				defaultPlan = planDefault(routeTargets, undefined);
				const shown = ignoredRuleNotices.get(state.sessionId) ?? new Set<string>();
				if (!preview && !shown.has(matchedRule.name)) {
					shown.add(matchedRule.name);
					ignoredRuleNotices.set(state.sessionId, shown);
					notifySafe(ctx, `Pi Auto Model: rule "${matchedRule.name}" matched, but no eligible model satisfies it. Using normal routing.`, "warning");
				}
			}
			const routePolicy = activeRule?.then.policy ?? state.manualOverrides.policy ?? config.policy;
			const retryTarget = previousFailure
				? chooseFailoverTarget(
						defaultPlan?.rankedTargets ?? [],
						previousFailure.targetId,
						previousFailure.attemptedTargetIds,
						config.aliases,
					)
				: undefined;
			const plan = retryTarget
				? {
						target: retryTarget,
						thinking: chooseThinkingLevel(retryTarget.model, profile),
						policy: defaultPlan?.policy ?? "balanced",
						score: defaultPlan?.score ?? {
							targetId: retryTarget.id,
							quality: 0,
							cost: 0,
							stickiness: 0,
							utility: 0,
						},
						reason: ["retry failover", `after ${previousFailure?.status}`],
						rankedTargets: [
							retryTarget,
							...(defaultPlan?.rankedTargets ?? []).filter((t) => t.id !== retryTarget.id),
						],
					}
				: defaultPlan;
			if (!plan) {
				const poolTargets = routeTargets.filter((target) => isInPool(target, activePool));
				const failures = poolTargets.length === 0
					? [`no candidate is in pool "${poolName}"`]
					: poolTargets.slice(0, 3).map((target) => `${target.id}: ${hardConstraintFailure(
						target, profile, contextTokensOf(ctx), { source: config.capabilitySource, overrides: config.benchmarkOverrides }, AUTO_MODEL_MAX_TOKENS,
					) ?? "not eligible"}`);
				notifySafe(
					ctx,
					`Pi Auto Model: no eligible model can satisfy this task's vision, context, or output requirements. Request blocked. ${failures.join("; ")}`,
					"error",
				);
				return { status: "blocked" };
			}
			const pinned = state.manualOverrides.pinnedTargetId
				? healthyTargets.find((target) => target.id === state.manualOverrides.pinnedTargetId)
				: undefined;
			const pinnedPlan = pinned
				? planRoute({
						outputTokenLimit: AUTO_MODEL_MAX_TOKENS,
						targets: [pinned],
						profile,
						contextTokens: contextTokensOf(ctx),
						policy: state.manualOverrides.policy,
						quota: quotaSignals,
						pool: activePool,
						latencyP95Ms,
						quality: qualitySignals,
						costMultipliers,
						prices,
						costQualityFloor: config.costPolicy?.qualityFloor,
						capabilityOptions: { source: config.capabilitySource, overrides: config.benchmarkOverrides },
					})
				: undefined;
			if (state.manualOverrides.pinnedTargetId && !pinnedPlan) return { status: "blocked" };
			let effectivePlan = pinnedPlan ?? plan;
			let shadowTargetId: string | undefined;
			if (config.shadow?.enabled && !pinnedPlan && !prefixPinnedTarget && !prefixPin.mode) {
				const currentId = state.sessionRoute.provider && state.sessionRoute.modelId
					? `${state.sessionRoute.provider}/${state.sessionRoute.modelId}`
					: state.startupModelId;
				const current = currentId ? plan.rankedTargets.find((target) => target.id === currentId) : undefined;
				const currentPlan = current ? planRoute({
					outputTokenLimit: AUTO_MODEL_MAX_TOKENS,
					targets: [current],
					profile,
					contextTokens: contextTokensOf(ctx),
					policy: routePolicy,
					costMultipliers,
					prices,
					costQualityFloor: config.costPolicy?.qualityFloor,
					capabilityOptions: { source: config.capabilitySource, overrides: config.benchmarkOverrides },
				}) : undefined;
				if (current && currentPlan) {
					shadowTargetId = effectivePlan.target.id;
					effectivePlan = {
						...currentPlan,
						rankedTargets: [current, ...plan.rankedTargets.filter((target) => target.id !== current.id)],
						reason: [`shadow kept ${current.id}`, `would select ${shadowTargetId}`],
					};
				}
			}
			let effectiveEstimate = estimateCost(
				effectivePlan.target,
				contextTokensOf(ctx),
				profile,
				prices.get(effectivePlan.target.id),
			);
			const limits = { ...config.budget, maxUsdPerTask: config.budget.maxUsdPerTask === undefined
				? undefined : Math.max(0, config.budget.maxUsdPerTask - classifierCostUsd) };
			let budgetDecision = budgetLedger.evaluate(
				effectiveEstimate,
				effectivePlan.target.model.provider,
				limits, Date.now(), state.sessionId,
			);
			if ((budgetDecision.action === "downgrade" || budgetDecision.action === "avoid") && !pinnedPlan) {
				const budgetTargets = budgetDecision.action === "avoid"
					? ruleTargets.filter((target) => target.model.provider !== effectivePlan.target.model.provider)
					: ruleTargets;
				const cheaperPlan = planRoute({
					outputTokenLimit: AUTO_MODEL_MAX_TOKENS,
					targets: budgetTargets,
					profile,
					currentTargetId: stickyTargetId,
					contextTokens: contextTokensOf(ctx),
					policy: "cost",
					quota: quotaSignals,
					pool: activePool,
					poolAttempts,
					latencyP95Ms,
					quality: qualitySignals,
					costMultipliers,
					prices,
					costQualityFloor: config.costPolicy?.qualityFloor,
					// A budget downgrade must not be vetoed by cost stickiness.
					costStickinessTolerance: 0,
					capabilityOptions: { source: config.capabilitySource, overrides: config.benchmarkOverrides },
				});
				if (cheaperPlan) {
					const cheaperEstimate = estimateCost(
						cheaperPlan.target,
						contextTokensOf(ctx),
						profile,
						prices.get(cheaperPlan.target.id),
					);
					if (cheaperEstimate < effectiveEstimate) {
						effectivePlan = cheaperPlan;
						effectiveEstimate = cheaperEstimate;
						budgetDecision = budgetLedger.evaluate(
							effectiveEstimate,
							effectivePlan.target.model.provider,
							limits, Date.now(), state.sessionId,
						);
					}
				}
			}
			if (budgetDecision.action === "block" || budgetDecision.action === "avoid") {
				notifySafe(
					ctx,
					`Pi Auto Model budget exceeded (${budgetDecision.exceeded.join(", ") || "task"}). Current model unchanged.`,
					"warning",
				);
				// Intentional user-configured stop: do not route around it.
				return { status: "blocked" };
			}
			if (!pinnedPlan) {
				const routeTags = [
					...(activeRule ? [`rule "${activeRule.name}"`] : []),
					...(ignoredRule ? [`rule "${ignoredRule.name}" ignored (no eligible model)`] : []),
					...(coldReason ? [`cache cold (${coldReason})`] : []),
				];
				if (routeTags.length) effectivePlan = { ...effectivePlan, reason: [...routeTags, ...effectivePlan.reason] };
			}
			const thinking = state.manualOverrides.thinkingMode === "fixed"
				? state.manualOverrides.fixedThinking ?? effectivePlan.thinking
				: state.manualOverrides.thinkingMode === "pi"
					? ctx.thinkingLevel ?? effectivePlan.thinking
					: activeRule?.then.thinking ?? effectivePlan.thinking;

			if (preview) {
				const ruleTrace = rulesDisabled
					? ["rules skipped while a pin is active"]
					: [...traceRules(rules, ruleFacts), ...(ignoredRule ? [`${ignoredRule.name} ignored: no eligible model`] : [])];
				return { status: "routed", plan: { ...effectivePlan, thinking }, ruleTrace };
			}

			// Store the ranked target list for route(). The selected model stays
			// pi-auto-model/auto; Pi dispatches each request to the routed physical model.
			const proxyTargets = [
				effectivePlan.target,
				...(effectivePlan.rankedTargets ?? []).filter(
					(t) => t.id !== effectivePlan.target.id,
				),
			];
			const pendingStream: PendingStreamRequest = {
				targets: proxyTargets,
				thinking,
				profile,
				requestId,
				sessionId: state.sessionId,
				estimatedCostUsd: effectiveEstimate,
				apisUsed: state.sessionRoute.apisUsed ?? [],
				prefixToStrip: prefixPin.mode || prefixPin.modelTargetId
					? _event.prompt.slice(0, _event.prompt.length - effectivePrompt.length) || undefined
					: undefined,
				firstOutputTimeoutMs: config.failover?.firstOutputTimeoutMs,
				maxAttempts: config.failover.maxAttempts,
				requestTimeoutMs: config.failover.requestTimeoutMs,
			};
			pendingStreams.set(state.sessionId, pendingStream);

			// Update sessionRoute optimistically (route() updates it when a response succeeds).
			state.sessionRoute = {
				provider: effectivePlan.target.model.provider,
				modelId: effectivePlan.target.model.id,
				thinking,
				apisUsed: [
					...new Set([
						...(state.sessionRoute.apisUsed ?? []),
						effectivePlan.target.model.api,
					]),
				],
			};
			state.updatedAt = Date.now();

			const now = Date.now();
			state.lastFailedRoute = undefined;
			state.cacheBoundary = undefined;
			state.activeTask = {
				requestId,
				startedAt: state.activeTask?.startedAt ?? now,
				lastActivityAt: now,
				phase: "applied",
				routeTargetId: effectivePlan.target.id,
				thinking,
				profile,
				estimatedCostUsd: effectiveEstimate,
				inputTokens: contextTokensOf(ctx),
				budgetSpentUsd: classifierCostUsd,
				attemptCount: classifierAttempts,
				unknownCostAttempts: classifierUnknownCosts,
				failover: retryTarget !== undefined,
				attemptedTargetIds: previousFailure
					? [...previousFailure.attemptedTargetIds, effectivePlan.target.id]
					: [effectivePlan.target.id],
			};
			store.recordDecision(state, {
				id: `route-${now}-${effectivePlan.target.id}`,
				targetId: effectivePlan.target.id,
				thinking,
				policy: effectivePlan.policy,
				reason: pinnedPlan
					? ["user pin", ...effectivePlan.reason]
					: prefixPinnedTarget
						? [`prefix @model:${prefixPin.modelTargetId}`, ...effectivePlan.reason]
						: prefixPin.mode
							? [`prefix @${prefixPin.mode}`, ...effectivePlan.reason]
							: effectivePlan.reason,
				score: effectivePlan.score,
				taskKinds: profile.kinds,
				createdAt: now,
				ruleName: activeRule?.name,
			});
			events.record({
				id: `route-${requestId}`,
				requestId,
				sessionId: state.sessionId,
				kind: "route_decision",
				at: now,
				targetId: effectivePlan.target.id,
				provider: effectivePlan.target.model.provider,
				modelId: effectivePlan.target.model.id,
				taskKinds: profile.kinds,
				costUsd: effectiveEstimate,
				metadata: {
					policy: effectivePlan.policy,
					utility: effectivePlan.score.utility,
					budgetAction: budgetDecision.action,
					shadowTargetId,
					ruleName: activeRule?.name,
					ignoredRuleName: ignoredRule?.name,
					cacheCold: coldReason,
				},
			});
			events.record({
				id: `budget-${requestId}`,
				requestId,
				sessionId: state.sessionId,
				kind: "budget_usage",
				at: now,
				targetId: effectivePlan.target.id,
				provider: effectivePlan.target.model.provider,
				costUsd: effectiveEstimate,
				metadata: {
					action: budgetDecision.action,
					exceeded: budgetDecision.exceeded.join(","),
				},
			});
			updateAutoModelStatus(ctx, state, effectivePlan.target.model);
			void appendDecision(join(globalDir, "auto-model", "decisions.jsonl"), state.lastDecision!).catch(() => {});
			notifySafe(
				ctx,
				`Pi Auto Model → ${effectivePlan.target.id} · ${thinking}\nWhy: ${[
					...effectivePlan.reason,
					...(budgetDecision.action !== "allow"
						? [`budget ${budgetDecision.action}`, ...budgetDecision.exceeded]
						: []),
				].join(" · ")}`,
				"info",
			);
			return { status: "routed" };
	}

	/**
	 * Fail-safe degradation: the normal pipeline produced no plan. Build the
	 * eligible real model list without bypassing hard compatibility, health,
	 * quota, budget, pin, or pool rules.
	 */
	function applyFallbackPlan(
		_event: BeforeAgentStartEvent,
		ctx: ExtensionContext,
		state: SessionRuntimeState,
		config: AutoModelConfig,
		requestId: string,
		allowPrefix: boolean,
	): void {
		let fallback: PendingStreamRequest | undefined;
		try {
			const prefixPin: ReturnType<typeof parsePrefixPin> = allowPrefix ? parsePrefixPin(_event.prompt) : {
				strippedPrompt: _event.prompt,
			};
			const effectivePrompt = prefixPin.strippedPrompt;
			const fallbackQuota = buildProviderQuotaSignals(metrics.providerUsageSnapshot(), config.quota);
			fallback = buildFallbackPending({
				ctx,
				prices: resolvePrices(config, resolvePiCandidates(ctx, config.constraints).targets),
				config: { ...config, pool: state.manualOverrides.pool ?? config.pool },
				pinnedTargetId: prefixPin.modelTargetId ?? state.manualOverrides.pinnedTargetId,
				minimumTier: prefixPin.mode ? modeToMinimumTier(prefixPin.mode) : undefined,
				requestId,
				sessionId: state.sessionId,
				prompt: effectivePrompt,
				imageCount: _event.images?.length,
				contextTokens: contextTokensOf(ctx),
				apisUsed: state.sessionRoute.apisUsed ?? [],
				prefixToStrip: prefixPin.mode || prefixPin.modelTargetId
					? _event.prompt.slice(0, _event.prompt.length - effectivePrompt.length) || undefined
					: undefined,
				lastRouteId: state.sessionRoute.provider && state.sessionRoute.modelId
					? `${state.sessionRoute.provider}/${state.sessionRoute.modelId}`
					: undefined,
				excludedTargetIds: [...circuits.snapshot()]
					.filter(([targetId]) => circuits.isOpen(targetId))
					.map(([targetId]) => targetId),
				excludedProviders: [...fallbackQuota]
					.filter(([, signal]) => isProviderQuotaBlocked(signal))
					.map(([provider]) => provider),
			});
		} catch {
			fallback = undefined;
		}
		if (!fallback) {
			notifySafe(
				ctx,
				"Pi Auto Model: no real model is available to run this request. Select a concrete model in /model to proceed.",
				"error",
			);
			return;
		}
		pendingStreams.set(state.sessionId, fallback);
		const first = fallback.targets[0];
		state.sessionRoute = {
			provider: first.model.provider,
			modelId: first.model.id,
			thinking: fallback.thinking,
			apisUsed: [
				...new Set([
					...(state.sessionRoute.apisUsed ?? []),
					first.model.api,
				]),
			],
		};
		state.activeTask = {
			requestId,
			startedAt: state.activeTask?.startedAt ?? Date.now(),
			lastActivityAt: Date.now(),
			phase: "applied",
			routeTargetId: first.id,
			thinking: fallback.thinking,
			profile: fallback.profile,
			estimatedCostUsd: fallback.estimatedCostUsd,
			inputTokens: contextTokensOf(ctx),
			budgetSpentUsd: state.activeTask?.budgetSpentUsd ?? 0,
			attemptCount: state.activeTask?.attemptCount ?? 0,
			unknownCostAttempts: state.activeTask?.unknownCostAttempts ?? 0,
			failover: false,
			attemptedTargetIds: [first.id],
		};
		state.updatedAt = Date.now();
		updateAutoModelStatus(ctx, state);
		notifySafe(
			ctx,
			`Pi Auto Model: routing unavailable; fell back to ${first.id} so your request can proceed.`,
			"warning",
		);
	}

	pi.on("after_provider_response", safeHandler<AfterProviderResponseEvent>(
		"after_provider_response",
		(event, ctx) => {
			const state = store.get(ctx.sessionManager.getSessionId());
			if (!state?.activeTask) return;
			const attempt = inflight.get(state.sessionId);
			const now = Date.now();
			// Headers belong to the physical provider that answered, not to the virtual model.
			const routeProvider = attempt?.target.model.provider ?? state.activeTask.routeTargetId?.split("/", 1)[0];
			const provider = isAutoModel(ctx.model) ? routeProvider ?? ctx.model?.provider : ctx.model?.provider ?? routeProvider;
			if (attempt) attempt.status = event.status;
			const observation = provider ? quotaAdapters.observe(provider, event.headers, now) : undefined;
			if (attempt && observation) attempt.quota = observation;
			if (observation) {
				state.activeTask.quotaObservation = mergeQuotaObservation(state.activeTask.quotaObservation, observation);
				events.record({
					id: `quota-${state.activeTask.requestId}-${now}`,
					requestId: state.activeTask.requestId,
					sessionId: state.sessionId,
					kind: "quota_observation",
					at: now,
					targetId: attempt?.target.id ?? state.activeTask.routeTargetId,
					provider,
					source: observation.source,
					metadata: { uvi: observation.uvi, retryAt: observation.retryAt },
				});
			}
			state.activeTask.lastActivityAt = now;
			state.updatedAt = now;
			// The circuit is updated once per request, when message_end settles it.
			if (event.status >= 400) state.activeTask.lastFailure = { status: event.status, at: now };
		},
	));

	/** Settles a task that never received agent_settled, keeping its real outcome when one is known. */
	function settleInterruptedTask(ctx: ExtensionContext, state: SessionRuntimeState): void {
		const previous = state.activeTask;
		if (!previous) return;
		if (previous.finalAttemptSuccess === undefined) previous.finalAttemptAborted = true;
		const failedRoute = state.lastFailedRoute;
		settleActiveTask(ctx, state.sessionId);
		// Settlement clears lastFailedRoute; keep it so the next task still avoids a failed target.
		if (previous.lastFailure && failedRoute) state.lastFailedRoute = failedRoute;
	}

	function settleActiveTask(ctx: ExtensionContext, sessionId: string, expectedRequestId?: string): void {
		const state = store.get(sessionId);
		if (!state?.activeTask) {
			return;
		}
		if (expectedRequestId && state.activeTask.requestId !== expectedRequestId) return;
		state.activeTask.phase = "settled";
		if (!state.activeTask.resultRecorded && state.activeTask.routeTargetId &&
			state.activeTask.finalAttemptSuccess !== undefined && !state.activeTask.finalAttemptAborted) {
			state.lastFailedRoute = undefined;
			metrics.record({
				targetId: state.activeTask.routeTargetId,
				success: state.activeTask.finalAttemptSuccess,
				latencyMs: Date.now() - state.activeTask.startedAt,
				estimatedCostUsd: state.activeTask.estimatedCostUsd,
				quotaObservation: state.activeTask.quotaObservation,
				failover: state.activeTask.failover,
			});
			const provider = state.activeTask.routeTargetId.split("/", 1)[0];
			events.record({
				id: `settled-${state.activeTask.requestId}`,
				requestId: state.activeTask.requestId,
				sessionId: state.sessionId,
				kind: "provider_response",
				at: Date.now(),
				targetId: state.activeTask.routeTargetId,
				provider,
				success: state.activeTask.finalAttemptSuccess,
				latencyMs: Date.now() - state.activeTask.startedAt,
			});
			void metrics.flush().catch(() => {});
		}
		// Successes are learned once per task; failed attempts are learned as they settle.
		if (state.activeTask.routeTargetId && state.activeTask.finalAttemptSuccess === true && !state.activeTask.finalAttemptAborted) {
			quality.record(state.activeTask.routeTargetId, state.activeTask.routeTargetId.split("/", 1)[0],
				state.activeTask.profile?.kinds ?? ["mixed"], true);
		}
		if (state.activeTask.routeTargetId) {
			const usage = state.activeTask.actualUsage;
			if (usage) {
				metrics.recordActual({
					targetId: state.activeTask.routeTargetId,
					estimatedCostUsd: state.activeTask.estimatedCostUsd ?? 0,
					actualCostUsd: usage.costUsd,
					inputTokens: usage.inputTokens,
					outputTokens: usage.outputTokens,
					cacheReadTokens: usage.cacheReadTokens,
					cacheWriteTokens: usage.cacheWriteTokens,
					costKnown: usage.costKnown,
				});
				events.record({
					id: `usage-${state.activeTask.requestId}`,
					requestId: state.activeTask.requestId,
					sessionId: state.sessionId,
					kind: "usage_actual",
					at: Date.now(),
					targetId: state.activeTask.routeTargetId,
					provider: state.activeTask.routeTargetId.split("/", 1)[0],
					costUsd: usage.costKnown ? usage.costUsd : undefined,
					metadata: {
						inputTokens: usage.inputTokens,
						outputTokens: usage.outputTokens,
						cacheReadTokens: usage.cacheReadTokens,
						cacheWriteTokens: usage.cacheWriteTokens,
						estimatedCostUsd: state.activeTask.estimatedCostUsd,
					},
				});
			}
		}
		const task = state.activeTask;
		events.record({ id: `task-${task.requestId}`, kind: "task_summary", requestId: task.requestId,
			sessionId, at: Date.now(), targetId: task.routeTargetId, taskKinds: task.profile?.kinds,
			latencyMs: Date.now() - task.startedAt, costUsd: task.budgetSpentUsd ?? 0,
			metadata: { outcome: task.finalAttemptAborted ? "cancelled" : task.finalAttemptSuccess === false ? "failure" : "unknown",
				costBasis: (task.attemptCount ?? 0) > 0 && task.unknownCostAttempts === 0 ? "reported" : "estimated",
				attempts: task.attemptCount ?? 0, toolErrors: task.toolCallErrors ?? 0,
				escalated: task.stageEscalated ?? false, escalationReason: task.escalationReason,
				policy: state.routingPolicy ?? "balanced" },
		});
		state.activeTask = undefined;
		state.lastTaskEndedAt = Date.now();
		pendingStreams.delete(state.sessionId);
		state.updatedAt = Date.now();
		updateAutoModelStatus(ctx, state);
		void metrics.flush().catch(() => {});
	}

	// Only agent_settled ends a task. agent_end also fires before Pi retries a failed request, and the
	// retry must find the task's route plan, so it never settles anything.
	pi.on("agent_settled", safeHandler<AgentSettledEvent>("agent_settled", (_event, ctx) => {
		const sessionId = ctx.sessionManager.getSessionId();
		dropInflight(sessionId);
		blockedRuns.delete(sessionId);
		settleActiveTask(ctx, sessionId);
	}));

	pi.on("message_update", safeHandler<MessageUpdateEvent>("message_update", (_event, ctx) => {
		const state = store.get(ctx.sessionManager.getSessionId());
		if (state?.activeTask) {
			state.activeTask.streamStarted = true;
			state.activeTask.phase = "running";
			state.activeTask.lastActivityAt = Date.now();
			const attempt = inflight.get(state.sessionId);
			if (attempt && attempt.firstOutputAt === undefined) attempt.firstOutputAt = Date.now();
		}
	}));

	pi.on("message_end", safeHandler<MessageEndEvent>("message_end", (event, ctx) => {
		const state = store.get(ctx.sessionManager.getSessionId());
		if (!state?.activeTask || event.message.role !== "assistant") return;
		if (event.message.stopReason === "aborted") state.activeTask.finalAttemptAborted = true;
		if (event.message.stopReason === "error") state.activeTask.finalAttemptSuccess = false;
		// Each routed request is settled once, against the physical target that actually answered.
		const attempt = inflight.get(state.sessionId);
		if (!attempt) {
			if (event.message.stopReason !== "error" && event.message.stopReason !== "aborted") state.activeTask.finalAttemptSuccess = true;
			return;
		}
		inflight.delete(state.sessionId);
		return settleAttempt(state, attempt, event.message as AssistantMessage);
	}));

	pi.on("tool_execution_start", safeHandler<ToolExecutionStartEvent>("tool_execution_start", (_event, ctx) => {
		const state = store.get(ctx.sessionManager.getSessionId());
		if (state?.activeTask) {
			state.activeTask.lastActivityAt = Date.now();
		}
	}));

	pi.on("tool_call", safeHandler<ToolCallEvent>("tool_call", (_event, ctx) => {
		const state = store.get(ctx.sessionManager.getSessionId());
		if (state?.activeTask) {
			state.activeTask.toolCallCount = (state.activeTask.toolCallCount ?? 0) + 1;
			state.activeTask.lastActivityAt = Date.now();
		}
	}));

	pi.on("tool_execution_end", safeHandler<ToolExecutionEndEvent>("tool_execution_end", (event, ctx) => {
		const state = store.get(ctx.sessionManager.getSessionId());
		if (state?.activeTask) {
			if (event.isError) {
				state.activeTask.toolCallErrors = (state.activeTask.toolCallErrors ?? 0) + 1;
				const kind = classifyToolFailure(event.toolName, event.result);
				const task = state.activeTask;
				task.recoveryFailures = kind === "execution" ? (task.lastRecoveryTool === event.toolName ? task.recoveryFailures ?? 0 : 0) + 1 : 0;
				task.lastRecoveryTool = event.toolName;
				events.record({ id: `tool-failure-${task.requestId}-${task.toolCallErrors}`, kind: "tool_failure",
					requestId: task.requestId, sessionId: state.sessionId, at: Date.now(), targetId: task.routeTargetId,
					metadata: { failureKind: kind, tool: event.toolName } });
				const pending = pendingStreams.get(state.sessionId);
				if (task.recoveryFailures >= 2 && !task.stageEscalated && pending) {
					const config = configs.get(state.sessionId) ?? DEFAULT_CONFIG;
					const strongest = pending.targets.filter((target) => !circuits.isOpen(target.id)).sort((left, right) =>
						tierRank(deriveCapabilityPrior(right.model, { source: config.capabilitySource, overrides: config.benchmarkOverrides }).overall) -
						tierRank(deriveCapabilityPrior(left.model, { source: config.capabilitySource, overrides: config.benchmarkOverrides }).overall),
					)[0];
					const capabilityOptions = { source: config.capabilitySource, overrides: config.benchmarkOverrides };
					if (strongest && pending.targets[0] && tierRank(deriveCapabilityPrior(strongest.model, capabilityOptions).overall) >
						tierRank(deriveCapabilityPrior(pending.targets[0].model, capabilityOptions).overall)) {
						pendingStreams.set(state.sessionId, {
							...pending,
							targets: [strongest, ...pending.targets.filter((target) => target.id !== strongest.id)],
							thinking: chooseThinkingLevel(strongest.model, pending.profile),
						});
						state.activeTask.stageEscalated = true;
						state.activeTask.escalationReason = `repeated ${event.toolName} execution errors`;
						events.record({
							id: `stage-escalation-${state.activeTask.requestId}`,
							requestId: state.activeTask.requestId,
							sessionId: state.sessionId,
							kind: "failover",
							at: Date.now(),
							targetId: strongest.id,
							metadata: { reason: state.activeTask.escalationReason, toolCallErrors: state.activeTask.toolCallErrors },
						});
					}
				}
			} else {
				state.activeTask.recoveryFailures = 0;
				state.activeTask.lastRecoveryTool = undefined;
			}
			state.activeTask.lastActivityAt = Date.now();
		}
	}));

	pi.on("context", async (event: ContextEvent, ctx) => {
		try {
			const state = store.get(ctx.sessionManager.getSessionId());
			const targetApi = ctx.model?.api;
			if (!state || !targetApi) {
				return;
			}
			// The virtual model's physical target is chosen per request, and Pi replays history across
			// physical models itself. Only the inline prefix pin has to be removed from what is sent.
			if (isAutoModel(ctx.model)) {
				const prefix = pendingStreams.get(state.sessionId)?.prefixToStrip;
				if (!prefix) return;
				const messages = stripPrefixFromLastUserMessage(event.messages as never, prefix) as unknown as typeof event.messages;
				return messages === event.messages ? undefined : { messages };
			}
			if (compatibilityAction(state.sessionRoute.apisUsed ?? [], targetApi) === "keep") {
				return;
			}
			return {
				messages: stripThinkingForRequest(event.messages) as typeof event.messages,
			};
		} catch (error) {
			notifySafe(ctx, `Pi Auto Model context failed: ${errorMessage(error)}`, "warning");
			return;
		}
	});

	pi.on(
		"session_before_compact",
		async (event, ctx) => {
			if (!contextIsCompatible(ctx)) {
				return { cancel: true };
			}
			const state = stateForContext(store, ctx);
			try {
				const config = configs.get(state.sessionId) ?? DEFAULT_CONFIG;
				const task = state.activeTask;
				const compactionConfig = task && config.budget.maxUsdPerTask !== undefined
					? { ...config, budget: { ...config.budget, maxUsdPerTask: Math.max(0, config.budget.maxUsdPerTask - (task.budgetSpentUsd ?? 0)) } }
					: config;
				return await handleBeforeCompact(event, ctx, state, compactionConfig, budgetLedger, circuits,
					resolvePrices(config, resolvePiCandidates(ctx, config.constraints).targets), (cost, reconciled) => {
						if (!task || state.activeTask !== task) return;
						task.budgetSpentUsd = (task.budgetSpentUsd ?? 0) + cost;
						task.unknownCostAttempts = (task.unknownCostAttempts ?? 0) + (reconciled ? -1 : 1);
						if (!reconciled) task.attemptCount = (task.attemptCount ?? 0) + 1;
					});
			} catch (error) {
				notifySafe(ctx, `Pi Auto Model compaction cancelled: ${errorMessage(error)}`);
				return { cancel: true };
			}
		},
	);

	// Older Pi versions never emit this event; routing then keeps cache stickiness.
	pi.on("session_compact", safeHandler<SessionCompactEvent>("session_compact", (event, ctx) => {
		if (!contextIsCompatible(ctx)) return;
		const state = store.get(ctx.sessionManager.getSessionId());
		if (state?.activation !== "active") return;
		state.cacheBoundary = { at: Date.now(), reason: "compaction" };
	}));

	pi.on(
		"session_before_fork",
		safeHandler<SessionBeforeForkEvent>("session_before_fork", (event, ctx) => {
			if (!contextIsCompatible(ctx)) {
				return;
			}
			handleBeforeFork(event, ctx, store);
		}),
	);

	pi.on(
		"session_before_switch",
		safeHandler<SessionBeforeSwitchEvent>("session_before_switch", (_event, ctx) => {
			const state = store.get(ctx.sessionManager.getSessionId());
			if (state) {
				state.updatedAt = Date.now();
				updateAutoModelStatus(ctx, state);
			}
		}),
	);

	pi.on(
		"session_shutdown",
		safeHandler<SessionShutdownEvent>("session_shutdown", async (_event, ctx) => {
			const state = store.get(ctx.sessionManager.getSessionId());
			if (state) settleInterruptedTask(ctx, state);
			clearAutoModelStatus(ctx);
			await Promise.allSettled([metrics.flush(), quality.flush(), events.flush()]);
			store.delete(ctx.sessionManager.getSessionId());
			pendingStreams.delete(ctx.sessionManager.getSessionId());
			routerHealth.delete(ctx.sessionManager.getSessionId());
			blockedRuns.delete(ctx.sessionManager.getSessionId());
			inflight.delete(ctx.sessionManager.getSessionId());
			ignoredRuleNotices.delete(ctx.sessionManager.getSessionId());
		}),
	);
}

function resolveAgentDir(): string {
	// Cross-platform home directory resolution, with a working-directory
	// fallback so extension startup can never fail on path resolution.
	// USERPROFILE is Windows-specific; HOME is the Unix convention;
	// os.homedir() is the most reliable cross-platform fallback.
	try {
		const home = process.env.USERPROFILE ?? process.env.HOME ?? homedir();
		return join(home, ".pi", "agent");
	} catch {
		return join(process.cwd(), ".pi", "agent");
	}
}
