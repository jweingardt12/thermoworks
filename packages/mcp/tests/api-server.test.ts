import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ApiDeviceList, ThermoworksApi } from "thermoworks-sdk";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createApiServer, ratePerMinute } from "../src/api-server.js";
import { HistoryStore, newSamples, Recorder } from "../src/recorder.js";

const NOW = new Date("2026-12-06T18:00:00Z");

function snapshot(value = 180, at = "2026-12-06T17:59:30Z"): ApiDeviceList {
	return {
		generatedAt: at,
		devices: [
			{
				id: "dev-smoke",
				serial: "SMK123",
				label: "Smoke Gateway",
				model: "Smoke X4",
				battery: 15,
				wifiSignal: -80,
				transmitIntervalSeconds: 60,
				nextExpectedConnection: "2026-12-06T18:01:00Z",
				channels: [
					{
						id: "1",
						number: 1,
						label: "Brisket",
						type: "probe",
						enabled: true,
						value,
						units: "F",
						probeFailed: false,
						alarming: false,
						alarmHigh: { enabled: true, value: 203, alarming: false },
						alarmLow: { enabled: false, value: null, alarming: false },
						lastTelemetrySaved: at,
					},
					{
						id: "2",
						number: 2,
						label: "Pit",
						enabled: true,
						value: 72,
						units: "F",
						probeFailed: true,
						alarming: false,
						lastTelemetrySaved: at,
					},
				],
			},
		],
	};
}

function fakeApi(list: ApiDeviceList = snapshot()) {
	return {
		listDevices: vi.fn(async () => list),
		me: vi.fn(async () => ({
			plan: { apiTier: "free" as const },
			rateLimit: { perMinute: 4, perDay: 3000 },
			recommendedPollSeconds: 60,
			apiKey: { name: "mcp", scopes: ["read:devices"], deviceIds: null },
		})),
		rateLimit: { limit: 4, remaining: 3, reset: null },
	} as unknown as ThermoworksApi & {
		listDevices: ReturnType<typeof vi.fn>;
		me: ReturnType<typeof vi.fn>;
	};
}

function tools(server: ReturnType<typeof createApiServer>) {
	return (server as any)._registeredTools as Record<
		string,
		{ handler: (a: any, e: any) => Promise<any>; annotations: any }
	>;
}

async function call(server: ReturnType<typeof createApiServer>, name: string, args: any = {}) {
	const r = await tools(server)[name].handler(args, {});
	const raw = r.content[0].text as string;
	try {
		return { r, body: JSON.parse(raw) };
	} catch {
		return { r, body: raw };
	}
}

let dir: string;
beforeEach(() => {
	dir = mkdtempSync(join(tmpdir(), "tw-mcp-"));
});
afterEach(() => {
	rmSync(dir, { recursive: true, force: true });
});

describe("api server", () => {
	it("registers only read-only tools", () => {
		const t = tools(createApiServer({ api: fakeApi() }));
		expect(Object.keys(t).sort()).toEqual(
			[
				"check_food_safety",
				"get_alarm_targets",
				"get_api_status",
				"get_device",
				"get_device_health_summary",
				"get_devices",
				"get_eta",
				"get_live_cook_snapshot",
				"get_temperature_history",
				"plan_cook",
			].sort(),
		);
		for (const tool of Object.values(t)) expect(tool.annotations.readOnlyHint).toBe(true);
	});

	it("lists devices with freshness and fences labels", async () => {
		const api = fakeApi();
		const { body } = await call(createApiServer({ api, now: () => NOW }), "get_devices");
		expect(body.source).toBe("api");
		const d = body.devices[0];
		expect(d.deviceLabel).toBe("[UNTRUSTED_DATA]Smoke Gateway[/UNTRUSTED_DATA]");
		expect(d.channels).toHaveLength(1); // failed probe hidden by default
		expect(d.channels[0]).toMatchObject({
			value: 180,
			readingAgeSeconds: 30,
			stale: false,
			alarmHigh: 203,
		});
	});

	it("never reports a failed probe's value", async () => {
		const { body } = await call(
			createApiServer({ api: fakeApi(), now: () => NOW }),
			"get_devices",
			{
				include_inactive: true,
			},
		);
		const pit = body.devices[0].channels.find((c: any) => c.id === "2");
		expect(pit.value).toBeNull();
		expect(pit.live).toBe(false);
	});

	it("serves a fresh recorder snapshot without calling the API", async () => {
		const store = new HistoryStore(dir);
		store.ensureDir();
		store.writeLatest({ fetchedAt: "2026-12-06T17:59:00Z", data: snapshot(190) });
		const api = fakeApi();
		const { body } = await call(
			createApiServer({ api, dataDir: dir, now: () => NOW }),
			"get_live_cook_snapshot",
		);
		expect(api.listDevices).not.toHaveBeenCalled();
		expect(body.source).toBe("recorder");
		expect(body.devices[0].probes[0].value).toBe(190);
	});

	it("falls back to the API when the snapshot is old", async () => {
		const store = new HistoryStore(dir);
		store.ensureDir();
		store.writeLatest({ fetchedAt: "2026-12-06T17:00:00Z", data: snapshot(150) });
		const api = fakeApi();
		const { body } = await call(
			createApiServer({ api, dataDir: dir, now: () => NOW }),
			"get_devices",
		);
		expect(api.listDevices).toHaveBeenCalledTimes(1);
		expect(body.source).toBe("api");
	});

	it("computes ETA from recorded samples", async () => {
		const store = new HistoryStore(dir);
		store.ensureDir();
		// 1°F per minute for 20 minutes, ending at 180°F
		const samples = Array.from({ length: 21 }, (_, i) => ({
			d: "dev-smoke",
			c: "1",
			t: new Date(NOW.getTime() - (20 - i) * 60_000).toISOString(),
			v: 160 + i,
			u: "F",
		}));
		store.append(samples);
		store.writeLatest({ fetchedAt: NOW.toISOString(), data: snapshot(180, NOW.toISOString()) });
		const { body } = await call(
			createApiServer({ api: fakeApi(), dataDir: dir, now: () => NOW }),
			"get_eta",
			{
				channel: 1,
			},
		);
		expect(body.target).toBe(203);
		expect(body.ratePerMinute).toBeCloseTo(1, 1);
		expect(body.eta.estimatedMinutes).toBeCloseTo(23, 0);
	});

	it("explains that history needs the recorder", async () => {
		const { r } = await call(createApiServer({ api: fakeApi() }), "get_temperature_history", {
			channel: 1,
		});
		expect(r.isError).toBe(true);
		expect(r.content[0].text).toMatch(/recorder/);
	});

	it("flags health issues", async () => {
		const { body } = await call(
			createApiServer({ api: fakeApi(), now: () => NOW }),
			"get_device_health_summary",
		);
		expect(body.devices[0].healthy).toBe(false);
		expect(body.devices[0].issues.join(" ")).toMatch(/battery low.*weak Wi-Fi.*probe/);
	});

	it("returns a readable error when no API key is configured", async () => {
		const saved = process.env.THERMOWORKS_API_KEY;
		delete process.env.THERMOWORKS_API_KEY;
		const { r } = await call(createApiServer({}), "get_devices");
		if (saved) process.env.THERMOWORKS_API_KEY = saved;
		expect(r.isError).toBe(true);
		expect(r.content[0].text).toMatch(/THERMOWORKS_API_KEY/);
	});
});

describe("recorder", () => {
	it("dedupes samples on lastTelemetrySaved", () => {
		const state: Record<string, string> = {};
		expect(newSamples(snapshot(), state)).toHaveLength(1); // failed probe skipped
		expect(newSamples(snapshot(), state)).toHaveLength(0);
		expect(newSamples(snapshot(181, "2026-12-06T18:00:30Z"), state)).toHaveLength(1);
	});

	it("polls, appends and writes the snapshot", async () => {
		const store = new HistoryStore(dir);
		store.ensureDir();
		const rec = new Recorder(fakeApi(), store, { log: () => {} });
		expect(await rec.pollOnce(NOW)).toBe(1);
		expect(await rec.pollOnce(NOW)).toBe(0);
		expect(store.readLatest()?.fetchedAt).toBe(NOW.toISOString());
		expect(store.read("dev-smoke", "1", new Date(NOW.getTime() - 3_600_000), NOW)).toHaveLength(1);
	});

	it("prunes old sample files", () => {
		const store = new HistoryStore(dir);
		store.ensureDir();
		store.append([{ d: "x", c: "1", t: "2026-11-01T00:00:00Z", v: 1, u: "F" }]);
		store.append([{ d: "x", c: "1", t: "2026-12-05T00:00:00Z", v: 1, u: "F" }]);
		expect(store.prune(14, NOW)).toEqual(["2026-11-01"]);
		expect(store.sampleDays()).toEqual(["2026-12-05"]);
	});
});

describe("ratePerMinute", () => {
	it("needs 3 samples over 5 minutes", () => {
		expect(ratePerMinute([{ t: "2026-12-06T18:00:00Z", v: 1 }])).toBeNull();
		expect(
			ratePerMinute([
				{ t: "2026-12-06T18:00:00Z", v: 100 },
				{ t: "2026-12-06T18:05:00Z", v: 105 },
				{ t: "2026-12-06T18:10:00Z", v: 110 },
			]),
		).toBeCloseTo(1);
	});
});
