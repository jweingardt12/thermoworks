/**
 * Local reading recorder for the ThermoWorks Integrations API.
 *
 * The official API only returns the latest reading per channel. The recorder
 * polls GET /v1/devices (with ETag) on the recommended interval, keeps the
 * newest snapshot in `latest.json`, and appends each new measurement (deduped
 * on lastTelemetrySaved) to a daily JSONL file. MCP tools read these files for
 * history, rate of change, ETA and stall detection, and serve "live" data from
 * the snapshot without spending API calls.
 */
import {
	existsSync,
	mkdirSync,
	readdirSync,
	readFileSync,
	renameSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { join } from "node:path";
import {
	type ApiDeviceList,
	hasLiveReading,
	type ThermoworksApi,
	ThermoworksApiAuthError,
	ThermoworksApiRateLimitError,
} from "thermoworks-sdk";

/** One stored measurement. */
export interface StoredSample {
	/** Device id. */
	readonly d: string;
	/** Channel id. */
	readonly c: string;
	/** Measurement time (lastTelemetrySaved), ISO 8601. */
	readonly t: string;
	/** Value in units `u`. */
	readonly v: number;
	readonly u: string | null;
}

export interface LatestSnapshot {
	/** When the recorder fetched it (ISO 8601). */
	readonly fetchedAt: string;
	readonly data: ApiDeviceList;
}

const SAMPLE_FILE = /^samples-(\d{4}-\d{2}-\d{2})\.jsonl$/;

function atomicWrite(path: string, content: string): void {
	const tmp = `${path}.${process.pid}.tmp`;
	writeFileSync(tmp, content, { mode: 0o600 });
	renameSync(tmp, path);
}

function dayOf(iso: string): string {
	return new Date(iso).toISOString().slice(0, 10);
}

/** File-backed store for the latest snapshot and per-day sample logs. */
export class HistoryStore {
	readonly dir: string;

	constructor(dir: string) {
		this.dir = dir;
	}

	ensureDir(): void {
		mkdirSync(this.dir, { recursive: true, mode: 0o700 });
	}

	readLatest(): LatestSnapshot | null {
		try {
			const parsed = JSON.parse(
				readFileSync(join(this.dir, "latest.json"), "utf8"),
			) as LatestSnapshot;
			if (!parsed?.fetchedAt || !Array.isArray(parsed?.data?.devices)) return null;
			return parsed;
		} catch {
			return null;
		}
	}

	writeLatest(snapshot: LatestSnapshot): void {
		atomicWrite(join(this.dir, "latest.json"), JSON.stringify(snapshot));
	}

	readState(): Record<string, string> {
		try {
			return JSON.parse(readFileSync(join(this.dir, "state.json"), "utf8")) as Record<
				string,
				string
			>;
		} catch {
			return {};
		}
	}

	writeState(state: Record<string, string>): void {
		atomicWrite(join(this.dir, "state.json"), JSON.stringify(state));
	}

	append(samples: readonly StoredSample[]): void {
		const byDay = new Map<string, string[]>();
		for (const s of samples) {
			const day = dayOf(s.t);
			const lines = byDay.get(day) ?? [];
			lines.push(JSON.stringify(s));
			byDay.set(day, lines);
		}
		for (const [day, lines] of byDay) {
			writeFileSync(join(this.dir, `samples-${day}.jsonl`), `${lines.join("\n")}\n`, {
				flag: "a",
				mode: 0o600,
			});
		}
	}

	/** Sample files on disk, oldest first. */
	sampleDays(): string[] {
		if (!existsSync(this.dir)) return [];
		return readdirSync(this.dir)
			.map((f) => SAMPLE_FILE.exec(f)?.[1])
			.filter((d): d is string => !!d)
			.sort();
	}

	/** Samples for one channel since `since`, oldest first. */
	read(deviceId: string, channelId: string, since: Date, until: Date = new Date()): StoredSample[] {
		const fromDay = since.toISOString().slice(0, 10);
		const toDay = until.toISOString().slice(0, 10);
		const sinceMs = since.getTime();
		const untilMs = until.getTime();
		const out: StoredSample[] = [];
		for (const day of this.sampleDays()) {
			if (day < fromDay || day > toDay) continue;
			let text: string;
			try {
				text = readFileSync(join(this.dir, `samples-${day}.jsonl`), "utf8");
			} catch {
				continue;
			}
			for (const line of text.split("\n")) {
				if (!line) continue;
				let s: StoredSample;
				try {
					s = JSON.parse(line) as StoredSample;
				} catch {
					continue;
				}
				if (s.d !== deviceId || s.c !== channelId) continue;
				const ms = Date.parse(s.t);
				if (ms >= sinceMs && ms <= untilMs) out.push(s);
			}
		}
		return out.sort((a, b) => Date.parse(a.t) - Date.parse(b.t));
	}

	/** Delete sample files older than `retentionDays`. Returns deleted day names. */
	prune(retentionDays: number, now: Date = new Date()): string[] {
		const cutoff = new Date(now.getTime() - retentionDays * 86_400_000).toISOString().slice(0, 10);
		const removed: string[] = [];
		for (const day of this.sampleDays()) {
			if (day < cutoff) {
				rmSync(join(this.dir, `samples-${day}.jsonl`), { force: true });
				removed.push(day);
			}
		}
		return removed;
	}
}

/** Extract new samples from a snapshot, updating `state` (device|channel → last timestamp). */
export function newSamples(data: ApiDeviceList, state: Record<string, string>): StoredSample[] {
	const out: StoredSample[] = [];
	for (const device of data.devices) {
		for (const ch of device.channels ?? []) {
			if (!hasLiveReading(ch)) continue;
			const key = `${device.id}|${ch.id}`;
			const t = ch.lastTelemetrySaved as string;
			if (state[key] === t) continue;
			state[key] = t;
			out.push({ d: device.id, c: ch.id, t, v: ch.value as number, u: ch.units ?? null });
		}
	}
	return out;
}

export interface RecorderOptions {
	/** Poll interval in seconds. Raised to the API's recommendedPollSeconds. Default 60. */
	intervalSeconds?: number;
	/** Days of samples to keep. Default 14. */
	retentionDays?: number;
	log?: (msg: string) => void;
}

/** Polls the API and writes to a HistoryStore until the signal aborts. */
export class Recorder {
	private readonly api: ThermoworksApi;
	private readonly store: HistoryStore;
	private readonly retentionDays: number;
	private readonly log: (msg: string) => void;
	private intervalSeconds: number;

	constructor(api: ThermoworksApi, store: HistoryStore, options: RecorderOptions = {}) {
		this.api = api;
		this.store = store;
		this.intervalSeconds = Math.max(15, options.intervalSeconds ?? 60);
		this.retentionDays = options.retentionDays ?? 14;
		this.log = options.log ?? ((m) => process.stderr.write(`${m}\n`));
	}

	/** One poll: fetch devices, save the snapshot, append new samples. Returns the count appended. */
	async pollOnce(now: Date = new Date()): Promise<number> {
		const data = await this.api.listDevices();
		const state = this.store.readState();
		const samples = newSamples(data, state);
		if (samples.length > 0) this.store.append(samples);
		this.store.writeState(state);
		this.store.writeLatest({ fetchedAt: now.toISOString(), data });
		return samples.length;
	}

	async run(signal?: AbortSignal): Promise<void> {
		this.store.ensureDir();
		try {
			const me = await this.api.me();
			if (me.recommendedPollSeconds && me.recommendedPollSeconds > this.intervalSeconds) {
				this.intervalSeconds = me.recommendedPollSeconds;
			}
			this.log(
				`recorder: tier=${me.plan?.apiTier ?? "?"} limit=${me.rateLimit?.perMinute ?? "?"}/min ${me.rateLimit?.perDay ?? "?"}/day interval=${this.intervalSeconds}s`,
			);
		} catch (err) {
			if (err instanceof ThermoworksApiAuthError) throw err;
			this.log(
				`recorder: could not read /v1/me (${(err as Error).message}); using ${this.intervalSeconds}s`,
			);
		}
		let lastPrune = 0;
		while (!signal?.aborted) {
			let wait = this.intervalSeconds;
			try {
				const n = await this.pollOnce();
				if (n > 0) this.log(`recorder: +${n} samples`);
			} catch (err) {
				if (err instanceof ThermoworksApiAuthError) throw err;
				if (err instanceof ThermoworksApiRateLimitError && err.retryAfterSeconds) {
					wait = Math.max(wait, err.retryAfterSeconds + 1);
				}
				this.log(`recorder: poll failed: ${(err as Error).message}`);
			}
			if (Date.now() - lastPrune > 3_600_000) {
				const removed = this.store.prune(this.retentionDays);
				if (removed.length) this.log(`recorder: pruned ${removed.join(", ")}`);
				lastPrune = Date.now();
			}
			await new Promise<void>((resolve) => {
				const timer = setTimeout(resolve, wait * 1000);
				signal?.addEventListener("abort", () => {
					clearTimeout(timer);
					resolve();
				});
			});
		}
	}
}
