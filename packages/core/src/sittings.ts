/**
 * One sitting of one piece of work (the owner's decision of 2026-12-01, item 17). The planner cuts long work into sessions of at most
 * 90 minutes with a rest between them (`SESSION_CAP`, `REST_MINUTES` and the gap in `packages/planner/src/optimizer.ts`), and each session
 * is its own block, so a three-hour task read as three cards on the calendar and three events on the phone. Blocks of the same work on
 * the same day whose gap is no longer than a rest, with nothing else in that gap, are one sitting: one card with its rests drawn inside,
 * one external event spanning it. Grouping is display and mapping only: the blocks, their ids and everything keyed by them (locks,
 * resizing, the completion check) stay as they are.
 */

/** The longest rest between two sessions of one sitting: the planner rests `max(10, gap)` and the gap goes up to 30 (`PARAM_RANGES`). */
export const SITTING_GAP_MAX_MINUTES = 30;

export type SittingPiece = { id: string; day?: string | undefined; start: string; end: string };
export type Sitting<T extends SittingPiece> = { members: T[]; breaks: Array<{ start: string; end: string }> };

const minutes = (time: string): number => {
  const [h, m] = time.split(":").map(Number);
  return (h ?? 0) * 60 + (m ?? 0);
};

/**
 * The work and step a scheduled block is for, from its id `scheduled:<order>[:<step>][:n]` (a step id is `v<version>s<n>`), or undefined
 * for anything that is not a scheduled work block.
 */
export function sittingKeyOfBlockId(id: string): string | undefined {
  const [kind, order, segment] = id.split(":");
  if (kind !== "scheduled" || !order) return undefined;
  return `${order}|${segment && /^v\d+s\d+$/.test(segment) ? segment : ""}`;
}

/**
 * Every item in day-and-time order, folded into sittings. `keyOf` names the work an item is for (undefined: never folded); two items with
 * the same key on the same day are one sitting when the later starts no more than `gapMax` minutes after the earlier ends and no other
 * item shares any of the time between them. Times are `HH:MM` on `day`. A sitting of one item has no breaks.
 */
export function groupSittings<T extends SittingPiece>(items: T[], keyOf: (item: T) => string | undefined, gapMax = SITTING_GAP_MAX_MINUTES): Array<Sitting<T>> {
  const sorted = [...items].sort((a, b) => (a.day ?? "").localeCompare(b.day ?? "") || minutes(a.start) - minutes(b.start) || minutes(a.end) - minutes(b.end));
  const sittings: Array<Sitting<T> & { key?: string | undefined }> = [];
  const open = new Map<string, Sitting<T> & { key?: string | undefined }>();
  for (const item of sorted) {
    const key = keyOf(item);
    const current = key === undefined ? undefined : open.get(`${item.day ?? ""}|${key}`);
    const last = current?.members.at(-1);
    if (current && last) {
      const from = minutes(last.end), to = minutes(item.start);
      const between = (other: T) => other !== last && other !== item && (other.day ?? "") === (item.day ?? "")
        && minutes(other.start) < Math.max(to, from + 1) && minutes(other.end) > from;
      if (to >= from && to - from <= gapMax && !items.some(between)) {
        current.members.push(item);
        if (to > from) current.breaks.push({ start: last.end, end: item.start });
        continue;
      }
    }
    const sitting = { members: [item], breaks: [], key };
    sittings.push(sitting);
    if (key !== undefined) open.set(`${item.day ?? ""}|${key}`, sitting);
  }
  return sittings.map(({ members, breaks }) => ({ members, breaks }));
}
