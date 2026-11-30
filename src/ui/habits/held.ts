import { useRef, useState } from "preact/hooks";
import { isDone, type DoneIndex } from "../../model/reduce";
import type { Habit } from "../../model/types";
import { useSettling } from "../hooks";
import { smartOrder, todaySections, type TodaySections } from "./Today";

/** Today's sections, and every habit in one list (the week grid with nothing hidden). */
export interface HabitLists extends TodaySections {
  all: Habit[];
}

const SECTIONS = ["open", "done", "notDue"] as const;

/**
 * `fresh`'s habits where `held` has them, so nothing moves under a finger:
 * - a habit in `open` stays there, ticked, excused or not;
 * - a ticked one stays wherever it is;
 * - an unticked one in a folded section goes where it now belongs (an undone
 *   mis-tap, something newly due), so nothing left to do is hidden.
 * One that's new to a list goes at its end.
 */
export function holdLists(held: HabitLists, fresh: HabitLists, done: (h: Habit) => boolean): HabitLists {
  const was = new Map(SECTIONS.flatMap((s) => held[s].map((h) => [h.id, s] as const)));
  const now: TodaySections = { open: [], done: [], notDue: [] };
  for (const s of SECTIONS)
    for (const h of fresh[s]) {
      const w = was.get(h.id);
      now[w && (w === "open" || done(h)) ? w : s].push(h);
    }
  const inOrder = (before: readonly Habit[], list: readonly Habit[]) => {
    const byId = new Map(list.map((h) => [h.id, h]));
    const kept = before.flatMap((h) => byId.get(h.id) ?? []);
    const ids = new Set(kept.map((h) => h.id));
    return [...kept, ...list.filter((h) => !ids.has(h.id))];
  };
  return {
    all: inOrder(held.all, fresh.all),
    open: inOrder(held.open, now.open),
    done: inOrder(held.done, now.done),
    notDue: inOrder(held.notDue, now.notDue),
  };
}

/** The same sections, each sorted again (a habit was pinned or unpinned). */
export function resortLists(lists: HabitLists, habits: readonly Habit[], idx: DoneIndex, today: string): HabitLists {
  const sort = (list: readonly Habit[]) => {
    const ids = new Set(list.map((h) => h.id));
    // from `habits`, whose drag order breaks ties
    return smartOrder(habits.filter((h) => ids.has(h.id)), idx, today);
  };
  return { all: sort(lists.all), open: sort(lists.open), done: sort(lists.done), notDue: sort(lists.notDue) };
}

/**
 * The habit lists, sorted (and done habits hidden) only at natural breaks: on
 * opening them, on coming back after a while (useSettling), and when `view`
 * changes (the day, the tag, Today or Week, Hide done). Between breaks they're
 * held still. `resort` sorts them without hiding anything, after a pin.
 */
export function useHabitLists(
  habits: readonly Habit[],
  idx: DoneIndex,
  today: string,
  hideDone: boolean,
  view: string,
): { lists: HabitLists; resort: () => void } {
  const settling = useSettling();
  const held = useRef<{ key: string; sorts: number; lists: HabitLists } | undefined>(undefined);
  // state, so a pin dropped on the slot it already has (no change to the doc) still renders
  const [sorts, setSorts] = useState(0);
  const key = JSON.stringify([today, hideDone, view]);
  const fresh: HabitLists = { ...todaySections(habits, idx, today, { hideDone }), all: smartOrder(habits, idx, today) };
  let lists = fresh;
  if (!settling && held.current?.key === key) {
    lists = holdLists(held.current.lists, fresh, (h) => isDone(idx, h, today));
    if (held.current.sorts !== sorts) lists = resortLists(lists, habits, idx, today);
  }
  held.current = { key, sorts, lists };
  return { lists, resort: () => setSorts((n) => n + 1) };
}
