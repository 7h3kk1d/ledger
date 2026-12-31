// The MCP tools: reading the ledger, and logging to it (check-ins, notes,
// excused days, and undoing what this agent wrote). Nothing here renames,
// archives or deletes habits, or touches the root doc: those stay in the app.
//
// Everything goes through the app's own model (src/model) and mutations
// (src/store/mutations.ts), so a day means here what it means in the app.
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import type { DocHandle } from "@automerge/automerge-repo";
import { z } from "zod";
import {
  activeHabits,
  archivedHabits,
  currentEvents,
  doneIndex,
  excusesOn,
  habitEventsOn,
  habitLog,
  localDate,
  manualDone,
  NOTE_TYPE,
  EXCUSE_TYPE,
  occurredDate,
  shiftDate,
  signalsOf,
  tagsOf,
  allTags,
  dayRange,
  type DoneIndex,
} from "../src/model/reduce";
import {
  dayState,
  excusable,
  expectationOf,
  habitStreak,
  isDue,
  progress,
  recentRate,
  scheduleLabel,
  streakUnit,
} from "../src/model/schedule";
import type { SignalIndex } from "../src/model/signals";
import type { Event, Habit, LedgerDoc } from "../src/model/types";
import { addNote, asAuthor, excuseDay, logEvent, tombstoneEvent } from "../src/store/mutations";
import { conflictedMaps, type LedgerSource } from "./peer";

export interface Signals {
  /** Linked-signal data for the doc's habits; `note` says why it may be missing or stale. */
  get(doc: LedgerDoc): Promise<{ index: SignalIndex; note?: string }>;
}

export interface Context {
  source: LedgerSource;
  signals: Signals;
  /** Today's local date (the server runs in the household's time zone). */
  today(): string;
}

export const INSTRUCTIONS = `Ledger is Alex's habit tracker. Each habit has a schedule (every day, certain weekdays, \
every N days/weeks/months, or N times a week/month/year). A day counts as done when it was checked in by hand or a \
linked signal (Apple Health, Strava, ...) says so. Excused days (sick, travelling) neither add to nor break a streak, \
and only day-by-day habits can be excused. Notes are only words about a day and never change it.

Use list_habits or day to see where things stand, habit_history for one habit over time, search_notes for notes. \
Write only what the person asked for: check_in, add_note, excuse_day. Everything you write is marked as yours, and \
undo takes back your own entries (give the event ids that check_in, add_note or excuse_day returned). You can't \
rename, archive or delete habits, or change schedules: the person does that in the app.

Dates are local YYYY-MM-DD in the household's time zone; leave date out for today.`;

const DATE = z
  .string()
  .regex(/^\d{4}-\d{2}-\d{2}$/)
  .describe("Local date, YYYY-MM-DD. Default: today");
const HABIT = z.string().min(1).max(200).describe("Habit name (case-insensitive; a unique part of it is enough) or id");

const READ = { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false };
const WRITE = { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false };

class ToolError extends Error {}

/** A habit by id, exact name, or a unique part of a name. Archived habits only by id or exact name. */
export function resolveHabit(doc: LedgerDoc, ref: string): Habit {
  const byId = doc.habits[ref];
  if (byId) return byId;
  const want = ref.trim().toLowerCase();
  const all = Object.values(doc.habits);
  const exact = all.filter((h) => h.name.trim().toLowerCase() === want);
  if (exact.length === 1) return exact[0]!;
  const active = activeHabits(doc);
  const pool = exact.length ? exact : active.filter((h) => h.name.toLowerCase().includes(want));
  if (pool.length === 1) return pool[0]!;
  if (!pool.length)
    throw new ToolError(`No habit matches "${ref}". Habits: ${active.map((h) => h.name).join(", ")}`);
  throw new ToolError(`"${ref}" matches several habits: ${pool.map((h) => `${h.name} (${h.id})`).join(", ")}`);
}

function habitSummary(doc: LedgerDoc, idx: DoneIndex, h: Habit, today: string) {
  const e = expectationOf(h);
  const streak = habitStreak(idx, h, today);
  return {
    id: h.id,
    name: h.name,
    schedule: scheduleLabel(e),
    tags: tagsOf(doc, h.id).map((t) => t.name),
    today: dayState(idx, h, today),
    due_today: isDue(idx, h, today),
    progress: progress(idx, h, today),
    streak: `${streak}${streakUnit(e) || (streak === 1 ? " day" : " days")}`,
    recent_rate: Math.round(recentRate(idx, h, today) * 100) / 100,
    linked_signals: signalsOf(h).length || undefined,
    archived: h.archived || undefined,
  };
}

function eventOut(e: Event) {
  return {
    event_id: e.id,
    when: e.occurred.kind === "instant" ? e.occurred.at : e.occurred.date,
    by: e.author,
    ...(typeof e.attrs.text === "string" ? { text: e.attrs.text } : {}),
    ...(typeof e.attrs.reason === "string" ? { reason: e.attrs.reason } : {}),
  };
}

const json = (v: unknown) => ({ content: [{ type: "text" as const, text: JSON.stringify(v, null, 1) }] });
const fail = (msg: string) => ({ content: [{ type: "text" as const, text: msg }], isError: true });

export function buildServer(agent: string, ctx: Context): McpServer {
  const server = new McpServer({ name: "ledger", version: "1.0.0" }, { instructions: INSTRUCTIONS });
  const author = `mcp:${agent}`;

  const read = async () => {
    const h = await ctx.source.ledger();
    const doc = h.doc();
    if (!doc) throw new ToolError("The ledger isn't loaded yet; try again in a moment.");
    const sig = await ctx.signals.get(doc);
    return { h, doc, idx: doneIndex(doc, sig.index), note: sig.note };
  };

  /** Run a write once the copy is fully synced; report whether the server has it. */
  const write = async (f: (h: DocHandle<LedgerDoc>, doc: LedgerDoc) => unknown) => {
    const h = await ctx.source.ledger();
    const why = ctx.source.notReady(h);
    if (why) throw new ToolError(`Not written: ${why}. Try again in a few seconds.`);
    const doc = h.doc() as LedgerDoc;
    const result = asAuthor(author, () => f(h, doc));
    const synced = await ctx.source.flushed(h, 5_000);
    const conflicts = conflictedMaps(h.doc() as LedgerDoc);
    if (conflicts.length) console.error(`conflict on ${conflicts.join(", ")} after a write by ${author}`);
    return {
      ...(result as object),
      saved_to_server: synced,
      ...(conflicts.length ? { warning: `conflicting copies of ${conflicts.join(", ")}: tell Alex` } : {}),
    };
  };

  const tool = <S extends z.ZodRawShape>(
    name: string,
    description: string,
    inputSchema: S,
    annotations: typeof READ,
    run: (args: z.infer<z.ZodObject<S>>) => Promise<unknown>,
  ) =>
    server.registerTool(name, { description, inputSchema, annotations }, (async (args: z.infer<z.ZodObject<S>>) => {
      try {
        return json(await run(args));
      } catch (e) {
        if (e instanceof ToolError) return fail(e.message);
        console.error(`${name}:`, e);
        return fail(`${name} failed: ${e instanceof Error ? e.message : String(e)}`);
      }
    }) as never);

  tool(
    "list_habits",
    "Every habit with its schedule, tags, how today stands (done, open, late, covered, rest, excused, unknown), " +
      "whether it's due, progress, streak and recent rate (0-1 over the last 14 days).",
    {
      tag: z.string().optional().describe("Only habits with this tag (name)"),
      include_archived: z.boolean().optional(),
    },
    READ,
    async ({ tag, include_archived }) => {
      const { doc, idx, note } = await read();
      const today = ctx.today();
      let habits = activeHabits(doc);
      if (include_archived) habits = [...habits, ...archivedHabits(doc)];
      if (tag) {
        const t = allTags(doc).find((x) => x.name.toLowerCase() === tag.toLowerCase());
        if (!t) throw new ToolError(`No tag "${tag}". Tags: ${allTags(doc).map((x) => x.name).join(", ")}`);
        habits = habits.filter((h) => tagsOf(doc, h.id).some((x) => x.id === t.id));
      }
      return { today, habits: habits.map((h) => habitSummary(doc, idx, h, today)), ...(note ? { note } : {}) };
    },
  );

  tool(
    "day",
    "One day at a glance: what's done, what's still due, and what's excused or resting, with that day's notes.",
    { date: DATE.optional() },
    READ,
    async ({ date }) => {
      const { doc, idx, note } = await read();
      const d = date ?? ctx.today();
      const groups: Record<string, { name: string; id: string; notes?: string[] }[]> = {};
      for (const h of activeHabits(doc)) {
        const state = dayState(idx, h, d);
        const notes = habitLog(doc, h.id)
          .filter((x) => x.date === d && x.kind === "note")
          .map((x) => x.text);
        (groups[state] ??= []).push({ name: h.name, id: h.id, ...(notes.length ? { notes } : {}) });
      }
      return { date: d, ...groups, ...(note ? { note } : {}) };
    },
  );

  tool(
    "habit_history",
    "One habit day by day: each day's state, check-ins (by whom, when), notes and excuses. Default: the last 30 days.",
    {
      habit: HABIT,
      from: DATE.optional().describe("First day, YYYY-MM-DD"),
      to: DATE.optional().describe("Last day, YYYY-MM-DD. Default: today"),
    },
    READ,
    async ({ habit, from, to }) => {
      const { doc, idx, note } = await read();
      const h = resolveHabit(doc, habit);
      const end = to ?? ctx.today();
      const start = from ?? shiftDate(end, -29);
      if (start > end) throw new ToolError("from is after to");
      const n = Math.round((Date.parse(end) - Date.parse(start)) / 86_400_000) + 1;
      if (n > 400) throw new ToolError("At most 400 days at a time");
      const log = habitLog(doc, h.id);
      const days = dayRange(end, n)
        .reverse()
        .map((d) => {
          const checkins = habitEventsOn(doc, h, d).map(eventOut);
          const entries = log.filter((x) => x.date === d).map((x) => ({ kind: x.kind, ...eventOut(x.event) }));
          return { date: d, state: dayState(idx, h, d), ...(checkins.length ? { checkins } : {}), ...(entries.length ? { entries } : {}) };
        });
      return { habit: habitSummary(doc, idx, h, ctx.today()), days, ...(note ? { note } : {}) };
    },
  );

  tool(
    "search_notes",
    "Find notes and excuse reasons containing some text (case-insensitive), newest first.",
    {
      query: z.string().min(1).max(200),
      habit: HABIT.optional(),
      limit: z.number().int().min(1).max(200).optional().describe("Default 50"),
    },
    READ,
    async ({ query, habit, limit }) => {
      const h = await ctx.source.ledger();
      const doc = h.doc() as LedgerDoc;
      const only = habit ? resolveHabit(doc, habit).id : undefined;
      const q = query.toLowerCase();
      const out = currentEvents(doc)
        .filter((e) => (e.typeId === NOTE_TYPE || e.typeId === EXCUSE_TYPE) && typeof e.attrs.habit === "string")
        .filter((e) => !only || e.attrs.habit === only)
        .filter((e) => String(e.attrs.text ?? e.attrs.reason ?? "").toLowerCase().includes(q))
        .map((e) => ({
          date: occurredDate(e.occurred),
          habit: doc.habits[e.attrs.habit as string]?.name ?? e.attrs.habit,
          kind: e.typeId === NOTE_TYPE ? "note" : "excuse",
          ...eventOut(e),
        }))
        .sort((a, b) => b.date.localeCompare(a.date))
        .slice(0, limit ?? 50);
      return { matches: out };
    },
  );

  tool(
    "check_in",
    "Mark a habit done on a day (default today), optionally with a note. If it's already checked in that day, " +
      "nothing changes. Only when the person says they did it.",
    { habit: HABIT, date: DATE.optional(), note: z.string().min(1).max(2000).optional() },
    WRITE,
    async ({ habit, date, note }) =>
      write((h, doc) => {
        const hb = resolveHabit(doc, habit);
        if (hb.archived) throw new ToolError(`${hb.name} is archived`);
        const now = new Date();
        const today = ctx.today();
        const d = date ?? today;
        if (d > today) throw new ToolError("Can't check in a day that hasn't happened yet");
        const already = manualDone(doneIndex(doc), hb, d);
        const ids: string[] = [];
        if (!already)
          ids.push(
            logEvent(h, {
              typeId: hb.eventTypeIds[0]!,
              // Stamp the moment only when it really falls on that day (not just before midnight
              // or with an injected clock); otherwise the whole day.
              occurred: localDate(now) === d ? { kind: "instant", at: now.toISOString() } : { kind: "day", date: d },
            }),
          );
        if (note) ids.push(addNote(h, hb.id, d, note));
        return { habit: hb.name, date: d, already_checked_in: already, event_ids: ids };
      }),
  );

  tool(
    "add_note",
    "Add a note about a habit's day (default today). A note never changes whether the day is done.",
    { habit: HABIT, text: z.string().min(1).max(2000), date: DATE.optional() },
    WRITE,
    async ({ habit, text, date }) =>
      write((h, doc) => {
        const hb = resolveHabit(doc, habit);
        const d = date ?? ctx.today();
        return { habit: hb.name, date: d, event_ids: [addNote(h, hb.id, d, text)] };
      }),
  );

  tool(
    "excuse_day",
    "Excuse a day-by-day habit's day (sick, travelling): it neither adds to nor breaks the streak. " +
      "Interval and N-per-period habits can't be excused.",
    { habit: HABIT, date: DATE.optional(), reason: z.string().max(500).optional() },
    WRITE,
    async ({ habit, date, reason }) =>
      write((h, doc) => {
        const hb = resolveHabit(doc, habit);
        if (!excusable(expectationOf(hb)))
          throw new ToolError(`${hb.name} (${scheduleLabel(expectationOf(hb))}) can't be excused`);
        const d = date ?? ctx.today();
        const before = excusesOn(doc, hb.id, d).length;
        excuseDay(h, hb.id, d, reason ?? "");
        const after = excusesOn(h.doc() as LedgerDoc, hb.id, d);
        return { habit: hb.name, date: d, already_excused: before > 0, event_ids: before ? [] : after.map((x) => x.event.id) };
      }),
  );

  tool(
    "undo",
    "Take back entries this agent wrote (check-ins, notes, excuses), by the event ids the write returned. " +
      "Other people's and devices' entries can't be undone here.",
    { event_ids: z.array(z.string().min(1)).min(1).max(50) },
    WRITE,
    async ({ event_ids }) =>
      write((h, doc) => {
        const live = new Map(currentEvents(doc).map((e) => [e.id, e]));
        const undone: string[] = [];
        const skipped: { event_id: string; why: string }[] = [];
        for (const id of event_ids) {
          const e = live.get(id);
          if (!e) skipped.push({ event_id: id, why: doc.events[id] ? "already undone or replaced" : "no such event" });
          else if (e.author !== author) skipped.push({ event_id: id, why: `written by ${e.author}, not you` });
          else {
            tombstoneEvent(h, e);
            undone.push(id);
          }
        }
        return { undone, skipped };
      }),
  );

  return server;
}

/** Today's local date, by the process time zone (TZ). */
export const todayLocal = () => localDate(new Date());
