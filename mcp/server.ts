// Ledger's MCP endpoint (Streamable HTTP, stateless, JSON responses): POST /mcp
// with a bearer token per agent. Reached from outside only through the
// Cloudflare Tunnel (ledger-mcp.abanduk.com); see the homelab repo's
// cluster/README.md, "Ledger MCP".
//
// Environment:
//   CONFIG       Ledger's config.json (the ledger-config ConfigMap): rootUrl
//   SYNC_URL     the sync server, e.g. ws://ledger-sync.ledger.svc.cluster.local
//   SIGNALS_URL  the signals service, e.g. http://signals.collectors.svc.cluster.local/signals (optional)
//   TOKENS       file of `<agent> <sha256>` lines (Secret mcp-tokens)
//   PORT         default 8081
//   MCP_RATE_PER_MIN  per agent, default 120
//   TZ           the household's time zone: "today" is local
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import type { AutomergeUrl } from "@automerge/automerge-repo";
import express from "express";
import { readFileSync } from "node:fs";
import { activeHabits, signalsOf } from "../src/model/reduce";
import { signalIndex } from "../src/model/signals";
import type { LedgerDoc } from "../src/model/types";
import { SignalsClient, type CacheStore } from "../src/signals/client";
import { rateLimiter, tokenFile } from "./auth";
import { SyncPeer } from "./peer";
import { buildServer, todayLocal, type Context, type Signals } from "./tools";

const env = (k: string, d?: string) => {
  const v = process.env[k] ?? d;
  if (v === undefined) throw new Error(`set ${k}`);
  return v;
};

const config = JSON.parse(readFileSync(env("CONFIG"), "utf8")) as { rootUrl?: string };
if (!config.rootUrl?.startsWith("automerge:")) throw new Error("config has no rootUrl");
const peer = new SyncPeer(env("SYNC_URL"), config.rootUrl as AutomergeUrl);
const tokens = tokenFile(env("TOKENS"));
const perMinute = Number(env("MCP_RATE_PER_MIN", "120"));
const limited = rateLimiter(perMinute);

/**
 * The signals service, through Ledger's own client. A full fetch of every
 * linked signal can take longer than a tool call should, so refreshes run in
 * the background (at most once a minute, and when the linked set changes) and
 * a call waits for one only briefly; otherwise it answers from the last one.
 */
function signalsFrom(base: string | undefined): Signals {
  let kept: Parameters<CacheStore["put"]>[0] | undefined;
  // The app's 30 s limit suits a phone; here a refresh runs in the background, so it can take longer.
  const slowFetch: typeof fetch = (url, init) => fetch(url, { ...init, signal: AbortSignal.timeout(180_000) });
  const client = new SignalsClient(base, { get: async () => kept, put: async (c) => void (kept = c) }, slowFetch, undefined);
  let startedAt = 0;
  let ids = "";
  let running: Promise<void> | undefined;
  return {
    async get(doc: LedgerDoc) {
      if (!base) return { index: new Map(), note: "linked signals aren't configured: only check-ins count" };
      const wanted = [...new Set(activeHabits(doc).flatMap(signalsOf))].sort();
      client.want(wanted);
      if (!running && (Date.now() - startedAt > 60_000 || wanted.join() !== ids)) {
        startedAt = Date.now();
        ids = wanted.join();
        running = client.refresh().finally(() => (running = undefined));
      }
      if (running) await Promise.race([running, new Promise((r) => setTimeout(r, 3_000))]);
      const s = client.snapshot;
      const age = s.lastOk ? Math.round((Date.now() - s.lastOk) / 60_000) : undefined;
      const note = !s.lastOk
        ? `linked signals not loaded yet${s.error ? ` (${s.error})` : ""}: days that depend on them show as unknown; check-ins are current`
        : s.error || age! > 5
          ? `linked signals are from ${age} min ago${s.error ? ` (${s.error})` : ""}; check-ins are current`
          : undefined;
      return { index: signalIndex(s.data), note };
    },
  };
}

const ctx: Context = { source: peer, signals: signalsFrom(process.env.SIGNALS_URL), today: todayLocal };

// Load the ledger and linked signals at start, so the first call doesn't wait for them.
peer.ledger().then(
  (h) => {
    console.log(`ledger ${h.documentId} loaded`);
    const t0 = Date.now();
    void ctx.signals.get(h.doc() as LedgerDoc).then(() => console.log(`signals: first answer after ${Date.now() - t0} ms`));
  },
  (e) => console.error("loading the ledger:", e),
);

const app = express();
app.disable("x-powered-by");
app.get("/healthz", (_req, res) => void res.json({ ok: true }));
app.get("/readyz", async (_req, res) => {
  try {
    const why = peer.notReady(await peer.ledger());
    res.status(why ? 503 : 200).json(why ? { ok: false, why } : { ok: true });
  } catch (e) {
    res.status(503).json({ ok: false, why: String(e) });
  }
});
app.use("/mcp", express.json({ limit: "1mb" }));
app.all("/mcp", async (req, res) => {
  const auth = req.get("authorization") ?? "";
  const agent = tokens.agentFor(auth.startsWith("Bearer ") ? auth.slice(7).trim() : undefined);
  if (!agent) {
    res.set("WWW-Authenticate", 'Bearer realm="ledger"');
    return void res.status(401).json({ jsonrpc: "2.0", error: { code: -32001, message: "unauthorized" }, id: null });
  }
  if (req.method !== "POST")
    return void res
      .status(405)
      .set("Allow", "POST")
      .json({ jsonrpc: "2.0", error: { code: -32000, message: "Method not allowed (stateless server: POST only)" }, id: null });
  const wait = limited(agent);
  if (wait)
    return void res
      .status(429)
      .set("Retry-After", String(wait))
      .json({ jsonrpc: "2.0", error: { code: -32002, message: `rate limited: at most ${perMinute} calls a minute; retry in ${wait} s` }, id: null });
  const server = buildServer(agent, ctx);
  const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined, enableJsonResponse: true });
  res.on("close", () => {
    void transport.close();
    void server.close();
  });
  try {
    await server.connect(transport);
    await transport.handleRequest(req, res, req.body);
  } catch (e) {
    console.error("mcp error", e);
    if (!res.headersSent) res.status(500).json({ jsonrpc: "2.0", error: { code: -32603, message: "internal error" }, id: null });
  }
});

const port = Number(env("PORT", "8081"));
app.listen(port, () => console.log(`ledger mcp on :${port}, TZ ${process.env.TZ ?? "(system)"}`));
