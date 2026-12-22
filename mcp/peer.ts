// The MCP server's own copy of the ledger: a long-running automerge-repo peer
// of the sync server, like any device, but kept in memory only (the whole
// ledger is well under a megabyte, so a restart just syncs it again).
//
// Writes wait for a full sync. A copy that has only part of the doc looks
// complete, and writing a map key the server already has replaces the
// server's map instead of merging (this hid every tag on 2026-10-29). So a
// write is refused until the server has reported its heads since we last
// connected and this copy has all of them.
import * as A from "@automerge/automerge";
import {
  decodeHeads,
  getConflicts,
  Repo,
  type AutomergeUrl,
  type DocHandle,
  type PeerId,
  type StorageId,
  type UrlHeads,
} from "@automerge/automerge-repo";
import { WebSocketClientAdapter } from "@automerge/automerge-repo-network-websocket";
import type { LedgerDoc, RootDoc } from "../src/model/types";
import { unsynced } from "../src/store/sync";

/** What the tools need from the ledger copy; tests give an in-memory one. */
export interface LedgerSource {
  /** The live ledger doc (the root's `current`). */
  ledger(): Promise<DocHandle<LedgerDoc>>;
  /** Why a write can't happen now, or undefined when it can. */
  notReady(h: DocHandle<LedgerDoc>): string | undefined;
  /** Wait until the server has every change made here: true, or false at the timeout. */
  flushed(h: DocHandle<LedgerDoc>, ms: number): Promise<boolean>;
}

/** Top-level maps a concurrent "create" could clobber; checked after each write. */
const MAPS = ["eventTypes", "habits", "events", "tags", "tagged"] as const;

export function conflictedMaps(doc: LedgerDoc): string[] {
  return MAPS.filter((k) => k in doc && getConflicts(doc, k) !== undefined);
}

interface Seen {
  heads: UrlHeads;
  at: number;
}

export class SyncPeer implements LedgerSource {
  private readonly net: WebSocketClientAdapter;
  private readonly repo: Repo;
  private connectedAt = 0;
  private readonly seen = new Map<string, Seen>();
  private readonly watched = new Set<string>();

  constructor(
    syncUrl: string,
    private readonly rootUrl: AutomergeUrl,
  ) {
    this.net = new WebSocketClientAdapter(syncUrl);
    this.repo = new Repo({ network: [this.net] });
    this.net.on("peer-candidate", () => {
      this.connectedAt = Date.now();
      console.log("sync: connected");
    });
    this.net.on("peer-disconnected", () => {
      this.connectedAt = 0;
      console.log("sync: disconnected");
    });
  }

  private serverStorageId(): StorageId | undefined {
    const peer = this.net.remotePeerId as PeerId | undefined;
    return peer ? this.repo.peerMetadataByPeerId[peer]?.storageId : undefined;
  }

  private watch(h: DocHandle<unknown>) {
    if (this.watched.has(h.documentId)) return;
    this.watched.add(h.documentId);
    h.on("remote-heads", ({ storageId, heads, timestamp }) => {
      const server = this.serverStorageId();
      if (server && storageId !== server) return;
      this.seen.set(h.documentId, { heads, at: Math.max(timestamp, Date.now()) });
    });
  }

  /** The server's heads for a doc, if it has told us since we last connected. */
  private serverHeads(h: DocHandle<unknown>): A.Heads | undefined {
    const s = this.seen.get(h.documentId);
    if (s && this.connectedAt && s.at >= this.connectedAt) return decodeHeads(s.heads);
    // reported before we started listening (the find itself synced it)
    const storageId = this.serverStorageId();
    const info = storageId ? h.getSyncInfo(storageId) : undefined;
    if (info && this.connectedAt && info.lastSyncTimestamp >= this.connectedAt) return decodeHeads(info.lastHeads);
    return undefined;
  }

  async ledger(): Promise<DocHandle<LedgerDoc>> {
    const signal = AbortSignal.timeout(30_000);
    const root = await this.repo.find<RootDoc>(this.rootUrl, { signal });
    this.watch(root);
    const current = root.doc()?.current;
    if (!current) throw new Error("the root doc has no current ledger");
    const h = await this.repo.find<LedgerDoc>(current as AutomergeUrl, { signal });
    this.watch(h);
    return h;
  }

  notReady(h: DocHandle<LedgerDoc>): string | undefined {
    if (!this.connectedAt) return "not connected to the sync server";
    const server = this.serverHeads(h);
    if (!server) return "still syncing with the server";
    const doc = h.doc();
    if (!doc || !A.hasHeads(doc, server)) return "still syncing with the server";
    return undefined;
  }

  flushed(h: DocHandle<LedgerDoc>, ms: number): Promise<boolean> {
    const done = () => {
      const server = this.serverHeads(h);
      const doc = h.doc();
      return !!server && !!doc && unsynced(doc, server) === 0;
    };
    if (done()) return Promise.resolve(true);
    return new Promise((resolve) => {
      const check = () => {
        // the listener in watch() runs first: it was added earlier
        if (done()) finish(true);
      };
      const timer = setTimeout(() => finish(false), ms);
      const finish = (ok: boolean) => {
        clearTimeout(timer);
        h.off("remote-heads", check);
        resolve(ok);
      };
      h.on("remote-heads", check);
    });
  }
}
