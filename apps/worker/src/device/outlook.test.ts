import { readFileSync } from "node:fs";
import path from "node:path";
import { afterEach, beforeEach, expect, test } from "vitest";
import { cleanCalendarPayload } from "@crossline/core";
import type { GraphDeltaPage } from "@crossline/connectors";
import { CrosslineStore } from "@crossline/db";
import { readOutlook, type OutlookReader } from "./outlook";
import { calendarItem, type DeviceState } from "./payloads";

let store: CrosslineStore;
let owner: string;
beforeEach(() => {
  store = new CrosslineStore(":memory:");
  owner = store.createPrincipalWithWorkspace("local-owner-principal", "个人").workspace.id;
  store.setSetting(owner, "calendar.graph.owner", "1");
  store.setSetting(owner, "calendar.sources", JSON.stringify([
    { accountId: "acct", calendarId: "cal-uw", label: "日历 · kyan47" },
    { accountId: "acct", calendarId: "cal-own", label: "Crossline · kyan47" }]));
});
afterEach(() => store.close());

const session = { credentialFor: (accountId: string) => ({ getAccessToken: async () => `token-${accountId}` }) };
const event = (id: string, extra: Partial<GraphDeltaPage["items"][number]> = {}) =>
  ({ provider: "graph_calendar", externalId: id, title: `T ${id}`, start: "2026-11-30T15:00:00.0000000", end: "2026-11-30T16:00:00.0000000", ...extra });
/** A calendar that pages twice before its deltaLink, as Graph's calendarView/delta does on a first read. */
const paged = (asked: Array<string | undefined>): OutlookReader => ({
  pullCalendar: async (cursor) => {
    asked.push(cursor);
    if (!cursor) return { items: [event("e1", { iCalUid: "u1", location: "CS 1240" }), event("gone", { removed: true })], cursor: "https://graph/x?$skiptoken=2" };
    return { items: [event("e2"), { provider: "graph_calendar", externalId: "no-time", title: "all day?" }], cursor: "https://graph/x?$deltatoken=end" };
  }
});

test("the computer reads each ticked calendar whole — every page, deletions and untimed items dropped, Crossline's own calendar never", async () => {
  const asked: Array<string | undefined> = [];
  const read = await readOutlook(store, owner, session, () => paged(asked), new Date("2026-11-29T12:00:00Z"));
  expect(asked).toEqual([undefined, "https://graph/x?$skiptoken=2"]);
  expect(read).toEqual({ payload: { readAt: "2026-11-29T12:00:00.000Z", sources: [{ key: "acct:cal-uw", label: "日历 · kyan47", events: [
    { id: "e1", title: "T e1", start: "2026-11-30T15:00:00.0000000", end: "2026-11-30T16:00:00.0000000", iCalUid: "u1", location: "CS 1240" },
    { id: "e2", title: "T e2", start: "2026-11-30T15:00:00.0000000", end: "2026-11-30T16:00:00.0000000" }] }] } });
  // What it sends passes the site's cleaner unchanged: the shape is the fixed one.
  if (read && "payload" in read) expect(cleanCalendarPayload(JSON.parse(JSON.stringify(read.payload)))).toEqual(read.payload);
});

test("nothing is sent when one calendar fails (it would read on the site as emptied) or when the sign-in is another local account's", async () => {
  const failing: OutlookReader = { pullCalendar: async () => { throw new Error("GRAPH_CREDENTIAL_UNAVAILABLE"); } };
  expect(await readOutlook(store, owner, session, () => failing)).toEqual({ failed: "GRAPH_CREDENTIAL_UNAVAILABLE" });
  const other = store.createPrincipalWithWorkspace("other-principal", "个人").workspace.id;
  store.setSetting(other, "calendar.sources", store.getSetting(owner, "calendar.sources")!);
  expect(await readOutlook(store, other, session, () => paged([]))).toBeUndefined();
  // Every calendar unticked here: an empty list is sent, so the site takes their blocks out.
  store.setSetting(owner, "calendar.sources", "[]");
  expect(await readOutlook(store, owner, session, () => paged([]), new Date("2026-11-29T12:00:00Z"))).toEqual({ payload: { readAt: "2026-11-29T12:00:00.000Z", sources: [] } });
});

test("a fallback: an account the hosted site reads with its own sign-in is not read here, and with none left nothing is sent", async () => {
  store.setSetting(owner, "calendar.sources", JSON.stringify([
    { accountId: "acct", calendarId: "cal-uw", label: "日历 · kyan47" },
    { accountId: "other", calendarId: "cal-x", label: "日历 · other" }]));
  // The site reads `acct` itself (mirrored from it): only `other` is read and sent here.
  store.setSetting(owner, "calendar.graph.read", JSON.stringify([{ id: "acct", username: "kyan47@wisc.edu" }]));
  const asked: string[] = [];
  const read = await readOutlook(store, owner, session, (_credential, calendarId) => { asked.push(calendarId); return paged([]); }, new Date("2026-11-29T12:00:00Z"));
  expect(asked).toEqual(["cal-x"]);
  expect(read && "payload" in read ? read.payload.sources.map((source) => source.key) : []).toEqual(["other:cal-x"]);
  // Once the site reads every ticked account, the computer stops sending.
  store.setSetting(owner, "calendar.graph.read", JSON.stringify([{ id: "acct", username: "" }, { id: "other", username: "" }]));
  expect(await readOutlook(store, owner, session, () => { throw new Error("not read"); })).toBeUndefined();
});

test("a read is queued when it changed, or unchanged after six hours; a newer one supersedes one not sent yet", () => {
  const state: DeviceState = { salt: "s".repeat(32), documents: {}, recordings: [] };
  const payload = (title: string, readAt: string) => ({ readAt, sources: [{ key: "a:c", label: "日历", events: [{ id: "e", title, start: "2026-11-30T15:00:00Z", end: "2026-11-30T16:00:00Z" }] }] });
  const first = calendarItem(payload("A", "2026-11-29T12:00:00.000Z"), state, new Date("2026-11-29T12:00:00Z"));
  expect(first).toMatchObject({ route: "/api/device/calendar", supersedes: "calendar" });
  expect(calendarItem(payload("A", "2026-11-29T12:15:00.000Z"), state, new Date("2026-11-29T12:15:00Z"))).toBeUndefined();
  expect(calendarItem(payload("B", "2026-11-29T12:30:00.000Z"), state, new Date("2026-11-29T12:30:00Z"))).toMatchObject({ body: { sources: [{ events: [{ title: "B" }] }] } });
  const again = calendarItem(payload("B", "2026-11-29T18:31:00.000Z"), state, new Date("2026-11-29T18:31:00Z"));
  expect(again?.id).not.toBe(first?.id);
});

test("the Outlook read on the computer is read-only: a read sign-in, the read class, no Graph writer and no write verb", () => {
  const source = readFileSync(path.join(import.meta.dirname, "outlook.ts"), "utf8");
  expect(source).toMatch(/access: "read"/);
  expect(source).not.toMatch(/MicrosoftGraphConnector|CrosslineCalendar|calendar-write|"(?:POST|PATCH|PUT|DELETE)"|fetch\(/);
});
