import { ThermoworksApi, ThermoworksApiAuthError } from "thermoworks-sdk";
import { API_SERVER_VERSION, startApiServer } from "./api-server.js";
import { HistoryStore, Recorder } from "./recorder.js";
import { startServer } from "./server.js";

const HELP = `thermoworks-mcp ${API_SERVER_VERSION} - MCP server for ThermoWorks Cloud

Usage:
  thermoworks-mcp            Run the MCP server on stdio
  thermoworks-mcp record     Poll the API and record readings (history, ETA, stalls)
  thermoworks-mcp check      Verify the API key and list devices

Options:
  --interval <s>        record: poll interval (default 60; raised to the API's recommendation)
  --retention-days <n>  record: days of readings to keep (default 14)
  --read-only           Accepted for compatibility; the API server is always read-only
  -h, --help            Show this help
  -v, --version         Show the version

Environment:
  THERMOWORKS_API_KEY   API key (twk_...). Create one in the ThermoWorks Cloud web app
                        under Account -> Integrations. Read-only by design.
  THERMOWORKS_DATA_DIR  Recorder directory. When set, live tools use the recorder's
                        snapshot and history/ETA tools read recorded samples.

Legacy (deprecated): THERMOWORKS_EMAIL / THERMOWORKS_PASSWORD run the old Firebase-login
server. ThermoWorks blocked that login with Firebase App Check in November 2026.
`;

const argv = process.argv.slice(2);
const flags = new Set(argv.filter((a) => a.startsWith("-")));
const command = argv.find((a) => !a.startsWith("-") && !/^\d+$/.test(a)) ?? "serve";

function option(name: string, fallback: number): number {
	const i = argv.indexOf(name);
	if (i === -1) return fallback;
	const n = Number(argv[i + 1]);
	if (!Number.isFinite(n) || n <= 0) {
		process.stderr.write(`${name} needs a positive number\n`);
		process.exit(2);
	}
	return n;
}

function requireKey(): string {
	const key = process.env.THERMOWORKS_API_KEY?.trim();
	if (!key) {
		process.stderr.write(
			"THERMOWORKS_API_KEY is not set. Create a key in the ThermoWorks Cloud web app (Account -> Integrations).\n",
		);
		process.exit(2);
	}
	delete process.env.THERMOWORKS_API_KEY;
	return key;
}

if (flags.has("-h") || flags.has("--help")) {
	process.stdout.write(HELP);
	process.exit(0);
}
if (flags.has("-v") || flags.has("--version")) {
	process.stdout.write(`${API_SERVER_VERSION}\n`);
	process.exit(0);
}

if (command === "record") {
	const dir = process.env.THERMOWORKS_DATA_DIR;
	if (!dir) {
		process.stderr.write("THERMOWORKS_DATA_DIR is required for record\n");
		process.exit(2);
	}
	const recorder = new Recorder(
		new ThermoworksApi({ apiKey: requireKey() }),
		new HistoryStore(dir),
		{
			intervalSeconds: option("--interval", 60),
			retentionDays: option("--retention-days", 14),
		},
	);
	const controller = new AbortController();
	process.on("SIGINT", () => controller.abort());
	process.on("SIGTERM", () => controller.abort());
	try {
		await recorder.run(controller.signal);
	} catch (err) {
		process.stderr.write(`recorder stopped: ${(err as Error).message}\n`);
		process.exit(err instanceof ThermoworksApiAuthError ? 3 : 1);
	}
} else if (command === "check") {
	const api = new ThermoworksApi({ apiKey: requireKey() });
	try {
		const me = await api.me();
		const list = await api.listDevices();
		process.stdout.write(
			`API key accepted. Tier: ${me.plan?.apiTier ?? "?"}; limits ${me.rateLimit?.perMinute ?? "?"}/min, ${me.rateLimit?.perDay ?? "?"}/day; poll every ${me.recommendedPollSeconds ?? "?"}s\n`,
		);
		process.stdout.write(`${list.devices.length} device(s):\n`);
		for (const d of list.devices) {
			const live = d.channels.filter(
				(c) => c.enabled && !c.probeFailed && typeof c.value === "number",
			);
			process.stdout.write(
				`  ${d.label ?? d.serial ?? d.id}  model=${d.model ?? "?"}  battery=${d.battery ?? "?"}  channels=${d.channels.length} live=${live.length}\n`,
			);
		}
	} catch (err) {
		process.stderr.write(`check failed: ${(err as Error).message}\n`);
		process.exit(1);
	}
} else if (command === "serve") {
	const legacy =
		!process.env.THERMOWORKS_API_KEY &&
		process.env.THERMOWORKS_EMAIL &&
		process.env.THERMOWORKS_PASSWORD;
	if (legacy) {
		process.stderr.write(
			"thermoworks-mcp: using the deprecated email/password login; ThermoWorks now blocks it with App Check. Set THERMOWORKS_API_KEY instead.\n",
		);
		await startServer({ readOnly: true });
	} else {
		await startApiServer();
	}
} else {
	process.stderr.write(`Unknown command: ${command}\n\n${HELP}`);
	process.exit(2);
}
