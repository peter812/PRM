import { useSyncExternalStore } from "react";

// "Show scheduled social checks" is shared with Settings Home, since the panel
// (and its switch) disappears when it has nothing to show.
const SHOW_SCHEDULED_KEY = "task-tracker-show-scheduled";
let showScheduledValue = (() => {
  try {
    return localStorage.getItem(SHOW_SCHEDULED_KEY) !== "0";
  } catch {
    return true;
  }
})();
const showScheduledListeners = new Set<() => void>();

/** Persists whether scheduled social checks are shown in the task tracker and notifies subscribers. */
export function setShowScheduledTasks(on: boolean) {
  showScheduledValue = on;
  try {
    localStorage.setItem(SHOW_SCHEDULED_KEY, on ? "1" : "0");
  } catch {}
  showScheduledListeners.forEach((l) => l());
}

/** Subscribes to the "show scheduled social checks" preference backed by localStorage. */
export function useShowScheduledTasks() {
  return useSyncExternalStore(
    (cb) => {
      showScheduledListeners.add(cb);
      return () => showScheduledListeners.delete(cb);
    },
    () => showScheduledValue
  );
}
