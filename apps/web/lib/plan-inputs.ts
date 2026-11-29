/**
 * Something the plan is made from changed (the owner's request of 2026-11-29: 「所有地方的响应都应该是实时的」). The schedule itself is
 * derived on read, so the page shows the change at once; what follows it elsewhere — the calendars it is written to — listens here
 * instead of waiting for the ten-minute pass. Called by `withUndo` and `undoOp` (every undoable change the person makes) and by the few
 * planner inputs saved outside them (travel, the device's zone, calendar subscriptions). No ledger write: an in-process signal only.
 */
type Listener = (workspaceId: string) => void;
const listeners = new Set<Listener>();

/** Registers a listener; returns its removal. `instrumentation.ts` registers the calendar publish (`schedulePublish`). */
export function onPlanInputsChanged(listener: Listener): () => void {
  listeners.add(listener);
  return () => { listeners.delete(listener); };
}

export function planInputsChanged(workspaceId: string): void {
  for (const listener of listeners) {
    try { listener(workspaceId); } catch { /* a listener's failure is its own */ }
  }
}

/**
 * `run` once per workspace after `ms` without another call: several changes in a row (a week painted stroke by stroke, a batch of
 * answers) are one publish, which is a full read and write of the calendar.
 */
export function perWorkspaceDebounce(run: (workspaceId: string) => void, ms: number): Listener {
  const timers = new Map<string, ReturnType<typeof setTimeout>>();
  return (workspaceId) => {
    clearTimeout(timers.get(workspaceId));
    const timer = setTimeout(() => { timers.delete(workspaceId); run(workspaceId); }, ms);
    (timer as { unref?: () => void }).unref?.();
    timers.set(workspaceId, timer);
  };
}
