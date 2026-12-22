import { describe, expect, it } from "vitest";
import { Repo, type DocHandle } from "@automerge/automerge-repo";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { currentEvents, doneIndex, excusesOn, notesOn } from "../src/model/reduce";
import { dayState } from "../src/model/schedule";
import type { LedgerDoc } from "../src/model/types";
import { createLedger } from "../src/store/root";
import { logEvent } from "../src/store/mutations";
import { parseTokens, rateLimiter, sha256 } from "./auth";
import type { LedgerSource } from "./peer";
import { buildServer } from "./tools";

const TODAY = "2026-12-21";

function setup(ready = true) {
  const repo = new Repo({});
  const h = createLedger(repo, [
    { name: "Floss", tags: ["Evening"] },
    { name: "Flonase" },
    { name: "Gym", expectation: { kind: "per", times: 3, unit: "week" } },
  ]);
  const source: LedgerSource = {
    ledger: async () => h,
    notReady: () => (ready ? undefined : "still syncing with the server"),
    flushed: async () => true,
  };
  return { h, source };
}

async function connect(source: LedgerSource, agent = "claude") {
  const server = buildServer(agent, { source, signals: { get: async () => ({ index: new Map() }) }, today: () => TODAY });
  const [a, b] = InMemoryTransport.createLinkedPair();
  await server.connect(a);
  const client = new Client({ name: "test", version: "0" });
  await client.connect(b);
  const call = async (name: string, args: Record<string, unknown> = {}) => {
    const r = (await client.callTool({ name, arguments: args })) as { content: { text: string }[]; isError?: boolean };
    const text = r.content[0]!.text;
    return { error: r.isError ? text : undefined, data: r.isError ? undefined : JSON.parse(text) };
  };
  return { client, call };
}

const doc = (h: DocHandle<LedgerDoc>) => h.doc() as LedgerDoc;
const habit = (h: DocHandle<LedgerDoc>, name: string) => Object.values(doc(h).habits).find((x) => x.name === name)!;

describe("ledger mcp tools", () => {
  it("lists only read and logging tools", async () => {
    const { client } = await connect(setup().source);
    const names = (await client.listTools()).tools.map((t) => t.name).sort();
    expect(names).toEqual(["add_note", "check_in", "day", "excuse_day", "habit_history", "list_habits", "search_notes", "undo"]);
  });

  it("checks in as the agent, once per day, with a note", async () => {
    const { h, source } = setup();
    const { call } = await connect(source);
    const r = await call("check_in", { habit: "floss", date: "2026-12-20", note: "after dinner" });
    expect(r.data).toMatchObject({ habit: "Floss", date: "2026-12-20", already_checked_in: false, saved_to_server: true });
    expect(r.data.event_ids).toHaveLength(2);
    const floss = habit(h, "Floss");
    expect(dayState(doneIndex(doc(h)), floss, "2026-12-20")).toBe("done");
    expect(notesOn(doc(h), floss.id, "2026-12-20").map((n) => n.text)).toEqual(["after dinner"]);
    for (const id of r.data.event_ids) expect(doc(h).events[id]!.author).toBe("mcp:claude");
    // a second check-in changes nothing (it never unchecks, unlike the app's toggle)
    const again = await call("check_in", { habit: "Floss", date: "2026-12-20" });
    expect(again.data).toMatchObject({ already_checked_in: true, event_ids: [] });
    expect(dayState(doneIndex(doc(h)), floss, "2026-12-20")).toBe("done");
  });

  it("refuses ambiguous habits, future days, and writes before sync", async () => {
    const { source } = setup();
    const { call } = await connect(source);
    expect((await call("check_in", { habit: "Flo" })).error).toMatch(/matches several habits/);
    expect((await call("check_in", { habit: "nope" })).error).toMatch(/No habit matches/);
    expect((await call("check_in", { habit: "Floss", date: "2026-12-22" })).error).toMatch(/hasn't happened/);
    const unsynced = await connect(setup(false).source);
    expect((await unsynced.call("check_in", { habit: "Floss" })).error).toMatch(/Not written: still syncing/);
    // reads still work before sync
    expect((await unsynced.call("list_habits")).data.habits).toHaveLength(3);
  });

  it("excuses only day-by-day habits", async () => {
    const { h, source } = setup();
    const { call } = await connect(source);
    expect((await call("excuse_day", { habit: "Gym" })).error).toMatch(/can't be excused/);
    const r = await call("excuse_day", { habit: "Floss", reason: "travelling" });
    expect(r.data).toMatchObject({ date: TODAY, already_excused: false });
    expect(excusesOn(doc(h), habit(h, "Floss").id, TODAY).map((x) => x.reason)).toEqual(["travelling"]);
  });

  it("undoes only its own entries", async () => {
    const { h, source } = setup();
    const mine = await connect(source, "claude");
    const other = await connect(source, "muse");
    const r = await mine.call("check_in", { habit: "Floss", date: "2026-12-19" });
    const byHand = logEvent(h, { typeId: habit(h, "Flonase").eventTypeIds[0]!, occurred: { kind: "day", date: "2026-12-19" } });
    const nope = await other.call("undo", { event_ids: [...r.data.event_ids, byHand] });
    expect(nope.data.undone).toEqual([]);
    expect(nope.data.skipped.map((s: { why: string }) => s.why)).toEqual(["written by mcp:claude, not you", "written by local, not you"]);
    const ok = await mine.call("undo", { event_ids: r.data.event_ids });
    expect(ok.data.undone).toEqual(r.data.event_ids);
    expect(dayState(doneIndex(doc(h)), habit(h, "Floss"), "2026-12-19")).not.toBe("done");
    expect((await mine.call("undo", { event_ids: r.data.event_ids })).data.skipped[0].why).toBe("already undone or replaced");
    // the hand-made check-in is untouched
    expect(currentEvents(doc(h)).some((e) => e.id === byHand)).toBe(true);
  });

  it("reads: list by tag, a day, history, note search", async () => {
    const { source } = setup();
    const { call } = await connect(source);
    await call("check_in", { habit: "Floss", note: "minty" });
    const list = await call("list_habits", { tag: "evening" });
    expect(list.data.habits.map((x: { name: string }) => x.name)).toEqual(["Floss"]);
    expect(list.data.habits[0]).toMatchObject({ today: "done", schedule: "Every day" });
    const day = await call("day");
    expect(day.data.done.map((x: { name: string }) => x.name)).toEqual(["Floss"]);
    const hist = await call("habit_history", { habit: "Floss", from: "2026-12-20" });
    expect(hist.data.days.map((d: { date: string }) => d.date)).toEqual(["2026-12-21", "2026-12-20"]);
    expect(hist.data.days[0].checkins[0].by).toBe("mcp:claude");
    expect((await call("search_notes", { query: "MINT" })).data.matches[0]).toMatchObject({ habit: "Floss", text: "minty" });
  });
});

describe("auth", () => {
  it("parses token lines and skips bad ones", () => {
    const h = sha256("x".repeat(40));
    const m = parseTokens(`# comment\nclaude ${h}\nBad Name ${h}\nmuse nothex\n`);
    expect([...m]).toEqual([[h, "claude"]]);
  });

  it("rate limits per agent per minute", () => {
    const limited = rateLimiter(2);
    expect([limited("a", 0), limited("a", 1), limited("b", 2)]).toEqual([0, 0, 0]);
    expect(limited("a", 30_000)).toBe(30);
    expect(limited("a", 61_000)).toBe(0);
  });
});
