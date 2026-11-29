import { createGraphAuthSession, GraphReadSource, type GraphCredentialProvider, type GraphDeltaPage } from "@crossline/connectors";
import { DEVICE_LIMITS, GRAPH_READ_ACCOUNTS_SETTING, readGraphReadAccounts, type DeviceCalendarPayload, type DeviceCalendarSource, type Locale } from "@crossline/core";
import type { CrosslineStore } from "@crossline/db";
// The stored calendar choice and whose the sign-in is: ledger reads only, no model, no plan (`device-mode.test.ts` admits this one import).
import { mayUseGraphLogin, readSelection, sourceKey } from "../calendar-sources";

/**
 * The person's Outlook calendars on a linked computer (docs/device-mode.md 「Outlook 日历」, 2026-11-29). The hosted site has no Microsoft
 * app, so its worker cannot read them; this computer still holds the sign-in it read them with before it was linked (the DPAPI token
 * cache, never sent). It reads the calendars ticked here — read-only: `GraphReadSource` has no write call — and the device worker sends
 * them through the outbox to `POST /api/device/calendar`, where the hosted worker's calendar sync picks them up.
 */
export type OutlookSession = { credentialFor(accountId: string): GraphCredentialProvider };
export type OutlookReader = { pullCalendar(cursor?: string): Promise<GraphDeltaPage> };

/** Graph caps a page; this caps one read so a broken stream cannot spin. */
const MAX_PAGES = 20;

/** This computer's Microsoft sign-in for reading, when the install has the app and someone signed in; otherwise nothing to read. */
export async function outlookSession(env: NodeJS.ProcessEnv = process.env): Promise<(OutlookSession & { getAccessToken(): Promise<string | undefined> }) | undefined> {
  const clientId = env.CROSSLINE_MS_CLIENT_ID?.trim();
  if (!clientId) return undefined;
  const session = await createGraphAuthSession({ clientId, ...(env.CROSSLINE_MS_TENANT_ID?.trim() ? { tenantId: env.CROSSLINE_MS_TENANT_ID.trim() } : {}), access: "read" });
  return await session.getAccessToken().catch(() => undefined) ? session : undefined;
}

/** One calendar's window whole: a fresh delta read to its last page, deletions and cancelled meetings left out. */
async function readWhole(reader: OutlookReader) {
  const items: GraphDeltaPage["items"] = [];
  let cursor: string | undefined;
  for (let page = 0; page < MAX_PAGES; page += 1) {
    const result = await reader.pullCalendar(cursor);
    if (result.resyncRequired) throw new Error("GRAPH_RESYNC_REQUIRED");
    items.push(...result.items);
    // A nextLink continues the window; the deltaLink (`$deltatoken`) or no link ends it.
    if (!result.cursor || /deltatoken=/i.test(result.cursor) || result.cursor === cursor) return items.filter((item) => !item.removed);
    cursor = result.cursor;
  }
  throw new Error("GRAPH_READ_TOO_LONG");
}

/**
 * What to send: every ticked calendar read whole, or nothing at all when this computer's sign-in belongs to another of its accounts or any
 * calendar failed this pass — a partial send would read on the site as that calendar emptied. An empty list (every calendar unticked here)
 * is sent, and takes the blocks it gave out of the hosted plan.
 *
 * A fallback since the hosted site reads Outlook itself (2026-11-29): an account it has its own read sign-in for (`calendar.graph.read`,
 * mirrored here) is not read on this computer, and once every ticked calendar is of such an account nothing is sent at all.
 */
export async function readOutlook(store: CrosslineStore, workspaceId: string, session: OutlookSession,
  makeReader: (credential: GraphCredentialProvider, calendarId: string) => OutlookReader, now = new Date()):
  Promise<{ payload: DeviceCalendarPayload } | { failed: string } | undefined> {
  if (!mayUseGraphLogin(store, workspaceId)) return undefined;
  const hosted = new Set(readGraphReadAccounts(store.getSetting(workspaceId, GRAPH_READ_ACCOUNTS_SETTING)).map((account) => account.id));
  const ticked = readSelection(store, workspaceId).filter((item) => !item.label.startsWith("Crossline · "));
  const mine = ticked.filter((item) => !hosted.has(item.accountId));
  if (hosted.size && !mine.length) return undefined;
  const sources: DeviceCalendarSource[] = [];
  for (const entry of mine.slice(0, DEVICE_LIMITS.calendars)) {
    const key = sourceKey(entry.accountId, entry.calendarId);
    let items: GraphDeltaPage["items"];
    try { items = await readWhole(makeReader(session.credentialFor(entry.accountId), entry.calendarId)); }
    catch (error) { return { failed: error instanceof Error ? error.message.split(":")[0]! : "GRAPH_READ_FAILED" }; }
    const events = items.flatMap((item) => item.start && item.end ? [{ id: item.externalId, title: item.title, start: item.start, end: item.end,
      ...(item.iCalUid ? { iCalUid: item.iCalUid } : {}), ...(item.location ? { location: item.location } : {}) }] : []);
    sources.push({ key, label: entry.label, events: events.slice(0, DEVICE_LIMITS.calendarEvents) });
  }
  return { payload: { readAt: now.toISOString(), sources } };
}

/** A reader per calendar, kept for the life of the worker so a recurring series' title is looked up once. */
export function outlookReaders(locale: () => Locale | undefined) {
  const readers = new Map<string, GraphReadSource>();
  return (credential: GraphCredentialProvider, calendarId: string): OutlookReader => {
    let reader = readers.get(calendarId);
    if (!reader) {
      const language = locale();
      reader = new GraphReadSource({ credential, calendarId, futureDays: 63, ...(language ? { locale: language } : {}) });
      readers.set(calendarId, reader);
    }
    return reader;
  };
}
