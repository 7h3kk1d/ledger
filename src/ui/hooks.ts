import { useEffect, useRef, useState } from "preact/hooks";
import { localDate } from "../model/reduce";

/**
 * Today's local date, kept current: re-checked when the app regains focus
 * (phones resume backgrounded tabs) and at the next local midnight.
 */
export function useToday(): string {
  const [today, setToday] = useState(() => localDate(new Date()));
  useEffect(() => {
    const check = () => setToday(localDate(new Date()));
    const now = new Date();
    const midnight = new Date(now.getFullYear(), now.getMonth(), now.getDate() + 1);
    const timer = setTimeout(check, midnight.getTime() - now.getTime() + 1000);
    document.addEventListener("visibilitychange", check);
    window.addEventListener("focus", check);
    return () => {
      clearTimeout(timer);
      document.removeEventListener("visibilitychange", check);
      window.removeEventListener("focus", check);
    };
  }, [today]);
  return today;
}

export function useMedia(query: string): boolean {
  const [match, setMatch] = useState(() => matchMedia(query).matches);
  useEffect(() => {
    const mq = matchMedia(query);
    const on = () => setMatch(mq.matches);
    mq.addEventListener("change", on);
    return () => mq.removeEventListener("change", on);
  }, [query]);
  return match;
}

/**
 * A per-device view preference in localStorage (a remembered tab, a filter):
 * undefined until set, or when storage is unavailable or holds something
 * `valid` rejects. Never for data that must persist or sync.
 */
export function usePref<T>(key: string, valid: (v: unknown) => v is T): [T | undefined, (v: T) => void] {
  const [value, setValue] = useState<T | undefined>(() => {
    try {
      const raw = localStorage.getItem(key);
      const v: unknown = raw === null ? undefined : JSON.parse(raw);
      return valid(v) ? v : undefined;
    } catch {
      return undefined;
    }
  });
  const set = (v: T) => {
    setValue(v);
    try {
      localStorage.setItem(key, JSON.stringify(v));
    } catch {
      // private mode or blocked storage: the choice lasts until reload
    }
  };
  return [value, set];
}

/** Away at least this long, coming back is a natural break; a quick app switch isn't. */
const AWAY_MS = 60_000;
/** How long what synced meanwhile has to arrive, unless the screen is touched first. */
const SETTLE_MS = 2000;

/**
 * True for a moment after a natural break (opening this, or coming back to the
 * app after AWAY_MS), while lists may still rearrange. Any touch, key, scroll
 * or click ends it before it's acted on.
 */
export function useSettling(): boolean {
  const [settling, setSettling] = useState(true);
  useEffect(() => {
    let hiddenAt = document.visibilityState === "hidden" ? Date.now() : undefined;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const stop = () => {
      clearTimeout(timer);
      setSettling(false);
    };
    const start = () => {
      clearTimeout(timer);
      setSettling(true);
      timer = setTimeout(stop, SETTLE_MS);
    };
    const onVisibility = () => {
      if (document.visibilityState === "hidden") {
        hiddenAt = Date.now();
        return;
      }
      if (hiddenAt !== undefined && Date.now() - hiddenAt >= AWAY_MS) start();
      hiddenAt = undefined;
    };
    start();
    // click too: a screen reader's activation comes without the others
    const inputs = ["pointerdown", "keydown", "wheel", "click"] as const;
    for (const e of inputs) document.addEventListener(e, stop, { capture: true, passive: true });
    document.addEventListener("visibilitychange", onVisibility);
    return () => {
      clearTimeout(timer);
      for (const e of inputs) document.removeEventListener(e, stop, { capture: true });
      document.removeEventListener("visibilitychange", onVisibility);
    };
  }, []);
  return settling;
}

const HOLD_MS = 450;

/**
 * Tap or hold, for any number of elements (one press at a time):
 * `press(onTap, onHold)` gives an element its handlers. Holding, or a
 * right-click, calls onHold, and the click that ends a hold is swallowed.
 * Moving the finger (a scroll) cancels a hold.
 *
 * While held, the element has the class `holding` (style.css grows a ring
 * around it over the hold), and phones that can vibrate buzz when it opens.
 */
export function usePress() {
  const timer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const held = useRef(false);
  const start = useRef<{ x: number; y: number } | undefined>(undefined);
  const el = useRef<HTMLElement | undefined>(undefined);
  const cancel = () => {
    clearTimeout(timer.current);
    timer.current = undefined;
    el.current?.classList.remove("holding");
    el.current = undefined;
  };
  useEffect(() => cancel, []);
  return (onTap: () => void, onHold: () => void) => ({
    onClick: () => {
      if (held.current) held.current = false;
      else onTap();
    },
    onContextMenu: (e: MouseEvent) => {
      e.preventDefault();
      cancel();
      onHold();
    },
    onPointerDown: (e: PointerEvent) => {
      if (e.button !== 0) return;
      held.current = false;
      start.current = { x: e.clientX, y: e.clientY };
      cancel();
      el.current = e.currentTarget as HTMLElement;
      el.current.classList.add("holding");
      timer.current = setTimeout(() => {
        held.current = true;
        cancel();
        navigator.vibrate?.(12);
        onHold();
      }, HOLD_MS);
    },
    onPointerMove: (e: PointerEvent) => {
      const p = start.current;
      if (p && timer.current && Math.hypot(e.clientX - p.x, e.clientY - p.y) > 10) cancel();
    },
    onPointerUp: cancel,
    onPointerCancel: cancel,
    onPointerLeave: cancel,
  });
}
