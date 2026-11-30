import { describe, expect, it } from "vitest";
import type { DoneIndex } from "../../model/reduce";
import { signalIndex, type Observation, type SignalData, type SignalInfo } from "../../model/signals";
import type { Expectation, Habit } from "../../model/types";
import type { Signals } from "../../signals/useSignals";
import { holdLists, resortLists, type HabitLists } from "./held";
import { isDone } from "../../model/reduce";
import { smartOrder, tileSub, todaySections } from "./Today";

const TODAY = "2026-10-21"; // a Wednesday
const habit = (id: string, expectation: Expectation = { kind: "daily" }, over: Partial<Habit> = {}): Habit =>
  ({ id, name: id, eventTypeIds: [id], expectation, ...over });
const index = (done: Record<string, string[]>, signals: Signals["index"] = new Map()): DoneIndex => ({
  types: new Map(Object.entries(done).map(([t, ds]) => [t, new Set(ds)])),
  signals,
});
const ids = (hs: Habit[]) => hs.map((h) => h.id);

const a = habit("a");
const b = habit("b");
const c = habit("c");
const tue = habit("tue", { kind: "weekdays", days: [2] }); // rests on Wednesdays
const all = [a, b, tue, c];

describe("todaySections", () => {
  const idx = index({ b: [TODAY] });
  it("keeps everything due, done or not, in place when done isn't hidden", () => {
    const s = todaySections(all, idx, TODAY, { hideDone: false });
    expect(ids(s.open)).toEqual(["a", "b", "c"]);
    expect(s.done).toEqual([]);
    expect(ids(s.notDue)).toEqual(["tue"]);
  });
  it("moves done habits to their own section when hidden, and unticking brings them back", () => {
    const s = todaySections(all, idx, TODAY, { hideDone: true });
    expect(ids(s.open)).toEqual(["a", "c"]);
    expect(ids(s.done)).toEqual(["b"]);
    expect(ids(todaySections(all, index({}), TODAY, { hideDone: true }).open)).toEqual(["a", "b", "c"]);
  });
  it("can put done ones last, for the widget", () => {
    expect(ids(todaySections(all, idx, TODAY, { hideDone: false, doneLast: true }).open)).toEqual(["a", "c", "b"]);
  });
  it("counts a habit done on its day off as done today", () => {
    const s = todaySections(all, index({ tue: [TODAY] }), TODAY, { hideDone: true });
    expect(ids(s.done)).toEqual(["tue"]);
    expect(s.notDue).toEqual([]);
  });
});

const RING = "src/ring/acct";
const INFO: SignalInfo = {
  id: RING, source: "src", account: "acct", label: "Ring", grain: "day", live: false,
  metrics: [
    { key: "calories", label: "Move", unit: "Cal", on: "observation", goal: "goal" },
    { key: "goal", label: "Goal", unit: "Cal", on: "observation" },
    { key: "latest", label: "Latest", unit: "Cal", on: "current" },
  ],
};
const signals = (obs: Observation[], current: Record<string, number> = {}): Signals => {
  const map = new Map<string, SignalData>([[RING, { observations: obs, current }]]);
  return {
    state: { enabled: true, catalog: [INFO], data: map, loading: false },
    index: signalIndex(map),
    info: (id) => (id === RING ? INFO : undefined),
    refresh: () => {},
  } as Signals;
};

describe("tileSub", () => {
  const none = signals([]);
  it("shows the streak for a daily habit", () => {
    expect(tileSub(none, index({ a: ["2026-10-19", "2026-10-20"] }), a, TODAY)).toBe("🔥 2");
    expect(tileSub(none, index({}), a, TODAY)).toBeUndefined();
  });
  it("shows where a period habit stands", () => {
    const thrice = habit("w", { kind: "per", times: 3, unit: "week" });
    expect(tileSub(none, index({ w: ["2026-10-19"] }), thrice, TODAY)).toBe("1/3 this week");
  });
  it("prefers today's value from linked data", () => {
    const s = signals([
      { id: "x", occurred: { kind: "day", date: TODAY }, effect: "info", metrics: { calories: 299, goal: 680 } },
    ]);
    const ring = habit("r", { kind: "daily" }, { eventTypeIds: [], signals: [RING] });
    expect(tileSub(s, index({}, s.index), ring, TODAY)).toBe("299 of 680 Cal");
  });
  it("shows the values picked to show with the name, before the streak", () => {
    const s = signals([], { latest: 44 });
    const h = habit("w", { kind: "daily" }, {
      eventTypeIds: [], signals: [RING], display: { metrics: [{ signal: RING, metric: "latest" }] },
    });
    expect(tileSub(s, index({}, s.index), h, TODAY)).toBe("44 Cal");
  });
});

describe("smartOrder", () => {
  const YESTERDAY = "2026-10-20";
  const linked = habit("linked", { kind: "daily" }, { eventTypeIds: ["linked"], signals: [RING] });
  it("puts habits ticked by hand first, then linked ones, done or not", () => {
    const idx = index({ b: [TODAY], linked: [TODAY] });
    expect(ids(smartOrder([linked, a, b, c], idx, TODAY))).toEqual(["a", "b", "c", "linked"]);
    expect(ids(smartOrder([linked, a, b, c], idx, TODAY, true))).toEqual(["a", "c", "linked", "b"]);
  });
  it("puts the habits kept up lately first, and keeps the drag order between equals", () => {
    expect(ids(smartOrder([a, b, c], index({ c: [YESTERDAY] }), TODAY))).toEqual(["c", "a", "b"]);
    expect(ids(smartOrder([a, b, c], index({ b: [YESTERDAY], c: [YESTERDAY] }), TODAY))).toEqual(["b", "c", "a"]);
  });
  it("holds pinned habits at their slot, at the end when the list is shorter", () => {
    const top = { ...c, pin: 0 };
    const far = { ...a, pin: 9 };
    expect(ids(smartOrder([far, b, top], index({ a: [YESTERDAY] }), TODAY))).toEqual(["c", "b", "a"]);
    // a pin beats being done today
    expect(ids(smartOrder([a, b, top], index({ c: [TODAY] }), TODAY, true))).toEqual(["c", "a", "b"]);
  });
  it("counts pins within each section", () => {
    const pinned = { ...c, pin: 0 };
    const s = todaySections([a, b, pinned], index({ a: [TODAY] }), TODAY, { hideDone: true });
    expect(ids(s.open)).toEqual(["c", "b"]);
    expect(ids(s.done)).toEqual(["a"]);
  });
});

describe("holdLists", () => {
  const lists = (hs: Habit[], idx: DoneIndex): HabitLists => ({
    ...todaySections(hs, idx, TODAY, { hideDone: true }),
    all: smartOrder(hs, idx, TODAY),
  });
  const hold = (held: HabitLists, hs: Habit[], idx: DoneIndex) =>
    holdLists(held, lists(hs, idx), (h) => isDone(idx, h, TODAY));
  const start = lists(all, index({ b: [TODAY] })); // a, c open; b done; tue not due

  it("keeps ticked and unticked habits where they are, with done hidden", () => {
    const ticked = hold(start, all, index({ a: [TODAY], b: [TODAY] }));
    expect(ids(ticked.open)).toEqual(["a", "c"]);
    expect(ids(ticked.done)).toEqual(["b"]);
    expect(ids(hold(ticked, all, index({ b: [TODAY] })).open)).toEqual(["a", "c"]);
  });
  it("brings a habit unticked in the done section back at the end, and leaves it there", () => {
    const back = hold(start, all, index({}));
    expect(ids(back.open)).toEqual(["a", "c", "b"]);
    expect(back.done).toEqual([]);
    expect(ids(hold(back, all, index({ b: [TODAY] })).open)).toEqual(["a", "c", "b"]);
  });
  it("leaves one ticked while not due in its section", () => {
    const s = hold(start, all, index({ b: [TODAY], tue: [TODAY] }));
    expect(ids(s.notDue)).toEqual(["tue"]);
    expect(ids(s.open)).toEqual(["a", "c"]);
  });
  it("holds the order as rates change, uses the new records, adds new habits at the end and drops removed ones", () => {
    const idx = index({ c: ["2026-10-20"], b: [TODAY] });
    const renamed = { ...a, name: "renamed" };
    const s = hold(start, [habit("new"), c, renamed, b], idx);
    expect(ids(s.open)).toEqual(["a", "c", "new"]);
    expect(s.open[0]!.name).toBe("renamed");
    expect(s.notDue).toEqual([]);
    expect(ids(s.all)).toEqual(["a", "b", "c", "new"]);
  });
  it("after a pin, sorts each section without hiding what was ticked since", () => {
    const idx = index({ a: [TODAY], b: [TODAY] });
    const hs = [a, b, tue, { ...c, pin: 0 }];
    const s = resortLists(hold(start, hs, idx), hs, idx, TODAY);
    expect(ids(s.open)).toEqual(["c", "a"]);
    expect(ids(s.done)).toEqual(["b"]);
  });
});
