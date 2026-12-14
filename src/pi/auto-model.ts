import type { ExtensionAPI, ExtensionVirtualModel } from "@earendil-works/pi-coding-agent";
import type { Model } from "@earendil-works/pi-ai";

export const AUTO_MODEL_PROVIDER = "pi-auto-model";
export const AUTO_MODEL_ID = "auto";
export const AUTO_MODEL_TARGET_ID = `${AUTO_MODEL_PROVIDER}/${AUTO_MODEL_ID}`;
export const AUTO_MODEL_MAX_TOKENS = 128_000;
/** API id Pi gives to virtual catalog entries. */
const VIRTUAL_MODEL_API = "pi-virtual";

export function isAutoModel(model: Model<any> | undefined): boolean {
	return model?.provider === AUTO_MODEL_PROVIDER && model.id === AUTO_MODEL_ID;
}

/** Pi never routes a virtual model to another virtual model. */
export function isVirtualModel(model: Pick<Model<any>, "api"> | undefined): boolean {
	return model?.api === VIRTUAL_MODEL_API;
}

/**
 * Registers `pi-auto-model/auto` as a Pi virtual model. Pi calls `route()` before every
 * request, then checks the routed physical model's context window (compacting first if needed)
 * and records the physical model on the assistant message. No window is declared here: before
 * the first response a made-up limit would stand in for every routed model's real one.
 */
export function registerAutoModel(pi: ExtensionAPI, route: ExtensionVirtualModel["route"]): void {
	pi.registerVirtualModel({
		provider: AUTO_MODEL_PROVIDER,
		id: AUTO_MODEL_ID,
		name: "Pi Auto Model",
		thinkingLevels: ["off", "minimal", "low", "medium", "high", "xhigh", "max"],
		input: ["text", "image"],
		route,
	});
}
