// Bearer tokens and a per-agent rate limit for the MCP endpoint.
//
// Tokens are never stored: the server reads a file of `<agent> <sha256 hex>`
// lines (a k8s Secret, mounted read-only) and hashes what a request presents.
// The file is read again when it changes, so a new token works without a
// restart. Make tokens with the homelab repo's scripts/mcp-token.
import { createHash } from "node:crypto";
import { readFileSync, statSync } from "node:fs";

export const sha256 = (s: string) => createHash("sha256").update(s).digest("hex");

const AGENT = /^[a-z0-9][a-z0-9-]{0,31}$/;
const HASH = /^[0-9a-f]{64}$/;

/** hash -> agent, from the file's lines; blank lines and `#` comments skipped, bad lines dropped. */
export function parseTokens(text: string): Map<string, string> {
  const out = new Map<string, string>();
  for (const raw of text.split("\n")) {
    const line = raw.trim();
    if (!line || line.startsWith("#")) continue;
    const [agent, hash, ...rest] = line.split(/\s+/);
    if (rest.length || !agent || !hash || !AGENT.test(agent) || !HASH.test(hash)) {
      console.warn("tokens: skipping a malformed line");
      continue;
    }
    out.set(hash, agent);
  }
  return out;
}

export interface Tokens {
  /** The agent a bearer token belongs to, or undefined. */
  agentFor(token: string | undefined): string | undefined;
}

export function tokenFile(path: string): Tokens {
  let mtime = -1;
  let byHash = new Map<string, string>();
  let lastError = "";
  const load = () => {
    try {
      const m = statSync(path).mtimeMs;
      if (m !== mtime) {
        byHash = parseTokens(readFileSync(path, "utf8"));
        mtime = m;
      }
    } catch (e) {
      // A missing file just means no tokens yet; anything else (e.g. EACCES) would refuse every
      // token silently, so say so, once per distinct error.
      const code = (e as NodeJS.ErrnoException).code ?? String(e);
      if (code !== "ENOENT" && code !== lastError) console.error(`tokens: cannot read ${path}: ${code}`);
      lastError = code;
      byHash = new Map();
      mtime = -1;
    }
  };
  return {
    agentFor(token) {
      if (!token || token.length < 32) return undefined;
      load();
      return byHash.get(sha256(token));
    },
  };
}

/** At most `perMinute` calls per agent in a fixed one-minute window; returns seconds to wait, or 0. */
export function rateLimiter(perMinute: number) {
  const buckets = new Map<string, { start: number; n: number }>();
  return (agent: string, now = Date.now()): number => {
    const b = buckets.get(agent) ?? { start: now, n: 0 };
    if (now - b.start > 60_000) {
      b.start = now;
      b.n = 0;
    }
    b.n++;
    buckets.set(agent, b);
    return b.n > perMinute ? Math.max(1, Math.ceil((b.start + 60_000 - now) / 1000)) : 0;
  };
}
