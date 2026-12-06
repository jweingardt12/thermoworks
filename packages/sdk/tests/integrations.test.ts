import { describe, expect, it, vi } from "vitest";
import {
	hasLiveReading,
	readingAgeSeconds,
	ThermoworksApi,
	ThermoworksApiAuthError,
	ThermoworksApiNotFoundError,
	ThermoworksApiRateLimitError,
} from "../src/integrations.js";

const KEY = "twk_test_0123456789";

function res(status: number, body?: unknown, headers: Record<string, string> = {}): Response {
	return new Response(body === undefined ? null : JSON.stringify(body), {
		status,
		headers: { "content-type": "application/json", ...headers },
	});
}

function makeApi(handler: (url: string, init: RequestInit) => Response) {
	const fetchMock = vi.fn(async (url: string | URL | Request, init?: RequestInit) =>
		handler(String(url), init ?? {}),
	);
	const api = new ThermoworksApi({ apiKey: KEY, fetch: fetchMock as unknown as typeof fetch });
	return { api, fetchMock };
}

describe("ThermoworksApi", () => {
	it("requires a key without whitespace", () => {
		expect(() => new ThermoworksApi({ apiKey: "" })).toThrow(/API key is required/);
		expect(() => new ThermoworksApi({ apiKey: "twk_a b" })).toThrow(/whitespace/);
	});

	it("sends the key only in the Authorization header", async () => {
		const { api, fetchMock } = makeApi(() =>
			res(200, { generatedAt: "2026-12-06T00:00:00Z", devices: [] }),
		);
		await api.listDevices();
		const [url, init] = fetchMock.mock.calls[0];
		expect(String(url)).toBe("https://api.cloud.thermoworks.com/v1/devices");
		expect(String(url)).not.toContain(KEY);
		expect((init?.headers as Record<string, string> | undefined)?.authorization).toBe(
			`Bearer ${KEY}`,
		);
	});

	it("reuses the cached body on 304 via If-None-Match", async () => {
		let n = 0;
		const body = { generatedAt: "2026-12-06T00:00:00Z", devices: [{ id: "d1", channels: [] }] };
		const { api, fetchMock } = makeApi((_url, init) => {
			n++;
			if (n === 1) return res(200, body, { etag: 'W/"abc"' });
			expect((init.headers as Record<string, string>)["if-none-match"]).toBe('W/"abc"');
			return new Response(null, { status: 304 });
		});
		await api.listDevices();
		const second = await api.listDevices();
		expect(second).toEqual(body);
		expect(fetchMock).toHaveBeenCalledTimes(2);
	});

	it("maps 401, 404 and 429 to typed errors without leaking the key", async () => {
		const statuses = [401, 404, 429];
		const { api } = makeApi(() => {
			const s = statuses.shift() as number;
			return res(s, { error: "x" }, s === 429 ? { "retry-after": "17" } : {});
		});
		const e1 = await api.me().catch((e) => e);
		expect(e1).toBeInstanceOf(ThermoworksApiAuthError);
		const e2 = await api.getDevice("dev-1").catch((e) => e);
		expect(e2).toBeInstanceOf(ThermoworksApiNotFoundError);
		const e3 = await api.listDevices().catch((e) => e);
		expect(e3).toBeInstanceOf(ThermoworksApiRateLimitError);
		expect(e3.retryAfterSeconds).toBe(17);
		for (const e of [e1, e2, e3]) expect(String(e.message)).not.toContain(KEY);
	});

	it("rejects malformed device ids before calling the API", () => {
		const { api, fetchMock } = makeApi(() => res(200, {}));
		expect(() => api.getDevice("../me")).toThrow(/Invalid device id/);
		expect(fetchMock).not.toHaveBeenCalled();
	});

	it("records rate-limit headers", async () => {
		const { api } = makeApi(() =>
			res(
				200,
				{},
				{ "x-ratelimit-limit": "4", "x-ratelimit-remaining": "3", "x-ratelimit-reset": "30" },
			),
		);
		await api.me();
		expect(api.rateLimit).toEqual({ limit: 4, remaining: 3, reset: "30" });
	});
});

describe("reading helpers", () => {
	const base = { id: "1", enabled: true, probeFailed: false, alarming: false };
	it("computes reading age from lastTelemetrySaved", () => {
		const now = new Date("2026-12-06T12:01:00Z");
		expect(readingAgeSeconds({ ...base, lastTelemetrySaved: "2026-12-06T12:00:00Z" }, now)).toBe(
			60,
		);
		expect(readingAgeSeconds({ ...base, lastTelemetrySaved: null }, now)).toBeNull();
	});
	it("only treats enabled, non-failed, timestamped numeric readings as live", () => {
		const ok = { ...base, value: 201.5, lastTelemetrySaved: "2026-12-06T12:00:00Z" };
		expect(hasLiveReading(ok)).toBe(true);
		expect(hasLiveReading({ ...ok, probeFailed: true })).toBe(false);
		expect(hasLiveReading({ ...ok, enabled: false })).toBe(false);
		expect(hasLiveReading({ ...ok, value: null })).toBe(false);
		expect(hasLiveReading({ ...ok, lastTelemetrySaved: null })).toBe(false);
		expect(hasLiveReading({ ...ok, status: "NO PROBE" })).toBe(false);
		expect(hasLiveReading({ ...ok, status: "NORMAL" })).toBe(true);
	});
});
