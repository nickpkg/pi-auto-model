import assert from "node:assert/strict";
import test from "node:test";
import { probePiCapabilities } from "../src/pi/capability-probe.ts";

const base = {
	on() {},
	registerCommand() {},
	setModel: async () => true,
	setThinkingLevel() {},
	appendEntry() {},
};

test("requires native virtual-model registration", () => {
	const without = probePiCapabilities(base as never);
	assert.equal(without.ok, false);
	assert.deepEqual(without.missing, ["registerVirtualModel"]);
	assert.equal(probePiCapabilities({ ...base, registerVirtualModel() {} } as never).ok, true);
});
