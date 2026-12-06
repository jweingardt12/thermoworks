/**
 * Client for the official ThermoWorks Cloud Integrations API
 * (https://cloud.thermoworks.com/api/docs/).
 *
 * Keys are created in the ThermoWorks Cloud web app under Account → Integrations,
 * look like `twk_…`, and are read-only. Since November 2026 this is the only
 * supported way for third-party clients to read device data: the old
 * email/password Firebase login is blocked by Firebase App Check.
 *
 * The key is only ever sent in the Authorization header, never in a URL.
 */

export const INTEGRATIONS_API_BASE_URL = "https://api.cloud.thermoworks.com";

/** One alarm threshold on a channel. */
export interface ApiAlarm {
	readonly enabled?: boolean;
	readonly value?: number | null;
	readonly alarming?: boolean;
}

/** A device channel (probe or sensor) and its latest reading. */
export interface ApiChannel {
	readonly id: string;
	readonly number?: number | null;
	readonly label?: string | null;
	readonly type?: string | null;
	readonly enabled: boolean;
	/** Latest reading, in `units`. */
	readonly value?: number | null;
	readonly units?: string | null;
	readonly status?: string | null;
	readonly probeFailed: boolean;
	readonly alarming: boolean;
	readonly alarmHigh?: ApiAlarm | null;
	readonly alarmLow?: ApiAlarm | null;
	readonly minimum?: number | null;
	readonly maximum?: number | null;
	/** Measurement time of `value`. Null when unavailable. */
	readonly lastTelemetrySaved?: string | null;
	/** Contact time, not measurement time. */
	readonly lastSeen?: string | null;
	readonly deviceId?: string;
}

/** A device and all of its channels. */
export interface ApiDevice {
	readonly id: string;
	readonly serial?: string | null;
	readonly label?: string | null;
	readonly model?: string | null;
	readonly type?: string | null;
	readonly firmware?: string | null;
	readonly locationId?: string | null;
	readonly battery?: number | null;
	readonly wifiSignal?: number | null;
	readonly gatewaySignal?: number | null;
	readonly lastSeen?: string | null;
	readonly nextExpectedConnection?: string | null;
	readonly transmitIntervalSeconds?: number | null;
	readonly channels: readonly ApiChannel[];
}

/** Response of GET /v1/devices. */
export interface ApiDeviceList {
	/** Snapshot time, not measurement time. */
	readonly generatedAt: string;
	readonly devices: readonly ApiDevice[];
}

/** Response of GET /v1/me. */
export interface ApiKeyInfo {
	readonly accountId?: string;
	readonly apiKey?: {
		readonly id?: string;
		readonly name?: string;
		readonly scopes?: readonly string[];
		readonly deviceIds?: readonly string[] | null;
	};
	readonly plan?: { readonly id?: string | null; readonly apiTier?: "free" | "paid" };
	readonly rateLimit?: { readonly perMinute?: number; readonly perDay?: number };
	readonly recommendedPollSeconds?: number;
}

/** Rate-limit headers from the last response, when present. */
export interface ApiRateLimitState {
	readonly limit: number | null;
	readonly remaining: number | null;
	readonly reset: string | null;
}

export interface ThermoworksApiOptions {
	/** API key (`twk_…`). */
	readonly apiKey: string;
	/** Override the API origin (tests, proxies). */
	readonly baseUrl?: string;
	/** Custom fetch implementation (tests). Defaults to global fetch. */
	readonly fetch?: typeof fetch;
	/** Per-request timeout in ms. Default 15000. */
	readonly timeoutMs?: number;
	/** User-Agent header. */
	readonly userAgent?: string;
}

/** Base error for Integrations API failures. Never contains the API key. */
export class ThermoworksApiError extends Error {
	readonly status: number;
	constructor(message: string, status: number) {
		super(message);
		this.name = "ThermoworksApiError";
		this.status = status;
	}
}

/** 401: missing, invalid, revoked or expired key. */
export class ThermoworksApiAuthError extends ThermoworksApiError {
	constructor() {
		super("ThermoWorks API key was rejected (missing, invalid, revoked or expired)", 401);
		this.name = "ThermoworksApiAuthError";
	}
}

/** 429: rate limit exceeded. */
export class ThermoworksApiRateLimitError extends ThermoworksApiError {
	/** Seconds to wait before retrying, from Retry-After. */
	readonly retryAfterSeconds: number | null;
	constructor(retryAfterSeconds: number | null) {
		super(
			`ThermoWorks API rate limit exceeded${retryAfterSeconds != null ? `; retry in ${retryAfterSeconds}s` : ""}`,
			429,
		);
		this.name = "ThermoworksApiRateLimitError";
		this.retryAfterSeconds = retryAfterSeconds;
	}
}

/** 404: not found, or not visible to this key. */
export class ThermoworksApiNotFoundError extends ThermoworksApiError {
	constructor(what: string) {
		super(`${what} not found, or not visible to this API key`, 404);
		this.name = "ThermoworksApiNotFoundError";
	}
}

const ID_PATTERN = /^[A-Za-z0-9:_-]{1,64}$/;

function headerNumber(headers: Headers, name: string): number | null {
	const raw = headers.get(name);
	if (raw == null || raw.trim() === "") return null;
	const n = Number(raw);
	return Number.isFinite(n) ? n : null;
}

/**
 * Read-only client for the ThermoWorks Cloud Integrations API, with ETag
 * caching (an unchanged response costs a 304, not a full payload).
 */
export class ThermoworksApi {
	private readonly apiKey: string;
	private readonly baseUrl: string;
	private readonly fetchImpl: typeof fetch;
	private readonly timeoutMs: number;
	private readonly userAgent: string;
	private readonly etagCache = new Map<string, { etag: string; body: unknown }>();
	private lastRateLimit: ApiRateLimitState = { limit: null, remaining: null, reset: null };

	constructor(options: ThermoworksApiOptions) {
		const key = options.apiKey?.trim();
		if (!key) throw new Error("A ThermoWorks API key is required (THERMOWORKS_API_KEY)");
		if (/\s/.test(key)) throw new Error("The ThermoWorks API key must not contain whitespace");
		this.apiKey = key;
		this.baseUrl = (options.baseUrl ?? INTEGRATIONS_API_BASE_URL).replace(/\/+$/, "");
		this.fetchImpl = options.fetch ?? globalThis.fetch.bind(globalThis);
		this.timeoutMs = options.timeoutMs ?? 15_000;
		this.userAgent =
			options.userAgent ?? "thermoworks-sdk (+https://github.com/jweingardt12/thermoworks)";
	}

	/** Rate-limit headers seen on the most recent response. */
	get rateLimit(): ApiRateLimitState {
		return this.lastRateLimit;
	}

	/** Describe the key, plan tier, limits and recommended poll interval. */
	me(): Promise<ApiKeyInfo> {
		return this.get<ApiKeyInfo>("/v1/me", "API key");
	}

	/** Every device the key can see, with all channels, in one request. */
	listDevices(): Promise<ApiDeviceList> {
		return this.get<ApiDeviceList>("/v1/devices", "Devices");
	}

	/** One device with all of its channels. */
	getDevice(deviceId: string): Promise<ApiDevice> {
		if (!ID_PATTERN.test(deviceId))
			throw new Error(`Invalid device id: ${JSON.stringify(deviceId)}`);
		return this.get<ApiDevice>(`/v1/devices/${encodeURIComponent(deviceId)}`, `Device ${deviceId}`);
	}

	/** One channel. Prefer getDevice to fetch all channels in a single call. */
	getChannel(deviceId: string, channelId: string): Promise<ApiChannel> {
		if (!ID_PATTERN.test(deviceId))
			throw new Error(`Invalid device id: ${JSON.stringify(deviceId)}`);
		return this.get<ApiChannel>(
			`/v1/devices/${encodeURIComponent(deviceId)}/channels/${encodeURIComponent(channelId)}`,
			`Channel ${channelId} on device ${deviceId}`,
		);
	}

	/** Service status. Does not need to succeed for the key to be valid. */
	async health(): Promise<unknown> {
		return this.get<unknown>("/v1/health", "Health");
	}

	private async get<T>(path: string, what: string): Promise<T> {
		const headers: Record<string, string> = {
			accept: "application/json",
			authorization: `Bearer ${this.apiKey}`,
			"user-agent": this.userAgent,
		};
		const cached = this.etagCache.get(path);
		if (cached) headers["if-none-match"] = cached.etag;

		const controller = new AbortController();
		const timer = setTimeout(() => controller.abort(), this.timeoutMs);
		let response: Response;
		try {
			response = await this.fetchImpl(`${this.baseUrl}${path}`, {
				method: "GET",
				headers,
				signal: controller.signal,
			});
		} catch (err) {
			const reason = err instanceof Error && err.name === "AbortError" ? "timed out" : "failed";
			throw new ThermoworksApiError(`ThermoWorks API request ${reason}`, 0);
		} finally {
			clearTimeout(timer);
		}

		this.lastRateLimit = {
			limit: headerNumber(response.headers, "x-ratelimit-limit"),
			remaining: headerNumber(response.headers, "x-ratelimit-remaining"),
			reset: response.headers.get("x-ratelimit-reset"),
		};

		if (response.status === 304 && cached) {
			await response.body?.cancel().catch(() => {});
			return cached.body as T;
		}
		if (response.status === 401 || response.status === 403) {
			await response.body?.cancel().catch(() => {});
			throw new ThermoworksApiAuthError();
		}
		if (response.status === 404) {
			await response.body?.cancel().catch(() => {});
			throw new ThermoworksApiNotFoundError(what);
		}
		if (response.status === 429) {
			await response.body?.cancel().catch(() => {});
			throw new ThermoworksApiRateLimitError(headerNumber(response.headers, "retry-after"));
		}
		if (!response.ok) {
			await response.body?.cancel().catch(() => {});
			throw new ThermoworksApiError(
				`ThermoWorks API returned HTTP ${response.status}`,
				response.status,
			);
		}

		let body: T;
		try {
			body = (await response.json()) as T;
		} catch {
			throw new ThermoworksApiError("ThermoWorks API returned invalid JSON", response.status);
		}
		const etag = response.headers.get("etag");
		if (etag) this.etagCache.set(path, { etag, body });
		return body;
	}
}

/** Age in seconds of a channel's reading (from lastTelemetrySaved), or null. */
export function readingAgeSeconds(channel: ApiChannel, now: Date = new Date()): number | null {
	if (!channel.lastTelemetrySaved) return null;
	const t = Date.parse(channel.lastTelemetrySaved);
	if (Number.isNaN(t)) return null;
	return Math.max(0, Math.round((now.getTime() - t) / 1000));
}

/**
 * Channel statuses that mean "no real reading" even when probeFailed is false.
 * An RFX gateway's empty ambient port reports status "NO PROBE" with an old,
 * plausible-looking value.
 */
const NO_READING_STATUS = /no[\s_-]*probe|unplugged|disconnected|probe[\s_-]*(fail|error)|^error$/i;

/**
 * True when a channel has a real probe reading: enabled, probe not failed,
 * no "no probe" status, a numeric value, and a measurement timestamp.
 */
export function hasLiveReading(channel: ApiChannel): boolean {
	return (
		channel.enabled &&
		!channel.probeFailed &&
		!(channel.status && NO_READING_STATUS.test(channel.status)) &&
		typeof channel.value === "number" &&
		Number.isFinite(channel.value) &&
		!!channel.lastTelemetrySaved
	);
}
