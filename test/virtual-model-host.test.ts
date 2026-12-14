/**
 * Runs pi-auto-model inside a real Pi AgentSession with scripted faux providers, so Pi's own
 * routing, compaction and retry code decides what happens. No network, no paid traffic.
 */
import assert from "node:assert/strict";
import { mkdir, mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { fauxAssistantMessage, fauxProvider, type AssistantMessage, type FauxProviderHandle } from "@earendil-works/pi-ai";
import {
	createAgentSession,
	DefaultResourceLoader,
	ModelRuntime,
	SessionManager,
	SettingsManager,
	type AgentSession,
} from "@earendil-works/pi-coding-agent";
import autoModel from "../extensions/auto-model.ts";

interface Host {
	session: AgentSession;
	providers: Record<string, FauxProviderHandle>;
	restore: () => void;
}

const usage = (tokens: number): AssistantMessage["usage"] => ({
	input: tokens, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: tokens,
	cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
});

async function host(models: Record<string, { window: number; cost?: number }>, config: object = {}, reserveTokens = 16_384): Promise<Host> {
	const retry = { enabled: true, maxRetries: 2, baseDelayMs: 1 };
	const root = await mkdtemp(join(tmpdir(), "pi-auto-model-host-"));
	await mkdir(join(root, ".pi", "agent"), { recursive: true });
	await writeFile(join(root, ".pi", "agent", "auto-model.json"), JSON.stringify({
		pricing: { litellm: { enabled: false } }, ...config,
		constraints: { providerAllow: Object.keys(models), ...(config as { constraints?: object }).constraints },
	}));
	const previous = { USERPROFILE: process.env.USERPROFILE, HOME: process.env.HOME };
	process.env.USERPROFILE = root;
	process.env.HOME = root;
	const modelRuntime = await ModelRuntime.create({ authPath: join(root, "auth.json"), modelsPath: null });
	const providers: Record<string, FauxProviderHandle> = {};
	for (const [provider, { window, cost = 0 }] of Object.entries(models)) {
		providers[provider] = fauxProvider({ provider, api: `faux-${provider}`,
			models: [{ id: "m", contextWindow: window, maxTokens: 32_000, cost: { input: cost, output: cost, cacheRead: 0, cacheWrite: 0 } }] });
		modelRuntime.registerNativeProvider(providers[provider].provider);
	}
	const settingsManager = SettingsManager.inMemory({ compaction: { enabled: true, reserveTokens, keepRecentTokens: 5_000 }, retry });
	const resourceLoader = new DefaultResourceLoader({ cwd: root, agentDir: root, extensionFactories: [autoModel], noExtensions: true, settingsManager } as never);
	await resourceLoader.reload();
	const first = Object.values(providers)[0].getModel();
	const { session } = await createAgentSession({ cwd: root, agentDir: root, modelRuntime, resourceLoader, settingsManager,
		sessionManager: SessionManager.inMemory(root), model: first as never, thinkingLevel: "off" });
	await session.bindExtensions({});
	const auto = modelRuntime.getModel("pi-auto-model", "auto");
	assert.ok(auto, "pi-auto-model/auto is in the catalog");
	await session.setModel(auto);
	return { session, providers, restore: () => {
		session.dispose();
		for (const [key, value] of Object.entries(previous)) if (value === undefined) delete process.env[key]; else process.env[key] = value;
	} };
}

/** Seeds history that a previous physical model answered, so Pi has real usage to estimate from. */
function seedHistory(h: Host, provider: string, totalTokens: number): void {
	const model = h.providers[provider].getModel();
	const text = "earlier discussion ".repeat(400);
	for (let i = 0; i < 6; i++) {
		h.session.sessionManager.appendMessage({ role: "user", content: [{ type: "text", text }], timestamp: Date.now() });
		const last = i === 5;
		h.session.sessionManager.appendMessage({ role: "assistant", content: [{ type: "text", text }], api: model.api, provider, model: model.id,
			usage: usage(last ? totalTokens : 1_000), stopReason: "stop", timestamp: Date.now() } as never);
	}
}

const answered = (h: Host) => h.session.messages.filter((m) => m.role === "assistant")
	.map((m) => (m as AssistantMessage).provider);

test("Pi compacts against the routed model's window before sending", async () => {
	// A 100k reserve makes Pi compact above 100k tokens on a 200k window, below the router's own
	// 15% context margin, so the router accepts the target and Pi decides whether to compact first.
	const h = await host({ bigco: { window: 1_000_000, cost: 5 }, smallco: { window: 200_000, cost: 0.1 } }, { policy: "cost" }, 100_000);
	try {
		seedHistory(h, "bigco", 120_000);
		h.providers.bigco.setResponses([fauxAssistantMessage("unused")]);
		h.providers.smallco.setResponses([fauxAssistantMessage("Summary of the earlier discussion."), fauxAssistantMessage("answered by smallco")]);
		await h.session.prompt("continue");
		assert.ok(h.session.sessionManager.getEntries().some((entry) => entry.type === "compaction"),
			"Pi compacted against the routed target's window before sending");
		assert.equal(h.providers.bigco.state.callCount, 0, "the request was routed away from the previous model");
		assert.equal(answered(h).at(-1), "smallco");
		assert.equal((h.session.messages.at(-1) as AssistantMessage).stopReason, "stop");
	} finally { h.restore(); }
});

test("a cross-tokenizer overflow is compacted by Pi and retried on the same target", async () => {
	const h = await host({ bigco: { window: 1_000_000 } });
	try {
		// The previous model counted 664k tokens; this target's tokenizer sees 1.076M.
		seedHistory(h, "bigco", 664_000);
		const overflow = fauxAssistantMessage("", { stopReason: "error", errorMessage: "prompt is too long: 1076000 tokens > 1000000 maximum" });
		const compacted = () => h.session.sessionManager.getEntries().some((entry) => entry.type === "compaction");
		let retries = 0;
		// Pi may need a second summary if the compaction boundary splits a turn.
		const respond = () => {
			if (!compacted()) return fauxAssistantMessage("Summary of the split turn.");
			retries++;
			return fauxAssistantMessage("recovered");
		};
		h.providers.bigco.setResponses([
			overflow,
			fauxAssistantMessage("Summary of the earlier discussion."),
			respond,
			respond,
		]);
		await h.session.prompt("continue");
		assert.equal(retries, 1, "the failed request is retried once after compaction");
		const last = h.session.messages.at(-1) as AssistantMessage;
		assert.equal(last.stopReason, "stop");
		assert.deepEqual(last.content, [{ type: "text", text: "recovered" }]);
		assert.equal(last.provider, "bigco", "the physical model is recorded, which is what lets Pi recognise the overflow");
	} finally { h.restore(); }
});

test("a physical stream that ends without finish_reason is retried on a fresh route, not a missing plan", async () => {
	const h = await host({ bigco: { window: 1_000_000, cost: 1 }, smallco: { window: 200_000, cost: 5 } }, { policy: "cost" });
	try {
		const broken = fauxAssistantMessage("", { stopReason: "error", errorMessage: "Stream ended without finish_reason" });
		h.providers.bigco.setResponses([broken]);
		h.providers.smallco.setResponses([fauxAssistantMessage("answered after retry")]);
		await h.session.prompt("write the file");
		assert.deepEqual(answered(h).filter(Boolean), ["smallco"], "only the successful response is in the transcript Pi replays");
		assert.equal(h.providers.bigco.state.callCount, 1);
		assert.equal(h.providers.smallco.state.callCount, 1);
		const final = h.session.messages.at(-1) as AssistantMessage;
		assert.equal(final.stopReason, "stop");
		assert.doesNotMatch(JSON.stringify(h.session.messages), /no approved route plan/i);
	} finally { h.restore(); }
});

test("an inline prefix pin routes the first prompt and is removed from what the provider receives", async () => {
	const h = await host({ bigco: { window: 1_000_000, cost: 1 }, smallco: { window: 200_000, cost: 5 } }, { policy: "cost" });
	try {
		let received = "";
		h.providers.smallco.setResponses([(context) => {
			received = JSON.stringify(context.messages.filter((m) => m.role === "user"));
			return fauxAssistantMessage("pinned");
		}]);
		await h.session.prompt("@model:smallco/m Explain this");
		assert.equal(h.providers.smallco.state.callCount, 1, "the pinned target answered");
		assert.equal(h.providers.bigco.state.callCount, 0);
		assert.match(received, /Explain this/);
		assert.doesNotMatch(received, /@model/);
	} finally { h.restore(); }
});

test("a budget block stops the request without calling any provider", async () => {
	const h = await host({ bigco: { window: 1_000_000, cost: 5 } }, { budget: { dailyUsd: 0, onExceed: "block" } });
	try {
		h.providers.bigco.setResponses([fauxAssistantMessage("must not run")]);
		await h.session.prompt("hello").catch(() => undefined);
		assert.equal(h.providers.bigco.state.callCount, 0);
		assert.equal((h.session.messages.at(-1) as AssistantMessage).stopReason, "error");
	} finally { h.restore(); }
});
