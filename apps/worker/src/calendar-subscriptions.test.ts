import { afterEach, beforeEach, expect, test } from "vitest";
import { CALENDAR_SUBSCRIPTIONS_SETTING, DEVICE_CALENDAR_SETTING, readSubscriptions } from "@crossline/core";
import { createMemorySecretStore } from "@crossline/connectors";
import { CrosslineStore } from "@crossline/db";
import { addSubscription, deviceCalendarSources, hasDeviceCalendar, removeSubscription, subscriptionSources } from "./calendar-subscriptions";
import { createGraphSync } from "./graph-sync";

const LINK = "webcal://p01-caldav.icloud.com/published/2/SECRET-TOKEN";
const calendar = (summary: string) => [
  "BEGIN:VCALENDAR", "VERSION:2.0", "X-WR-CALNAME:Home",
  "BEGIN:VEVENT", "UID:a@example.com", `SUMMARY:${summary}`, "DTSTART:20261014T150000Z", "DTEND:20261014T160000Z", "END:VEVENT",
  "END:VCALENDAR", ""].join("\r\n");

let store: CrosslineStore;
let workspaceId: string;
let served: { body: string; type: string };
const fetched: string[] = [];
const deps = () => ({
  secrets, now: () => new Date("2026-10-14T12:00:00Z"),
  fetch: { isPublicHost: async () => true, fetchImpl: (async (url: string) => {
    fetched.push(url);
    return new Response(served.body, { status: 200, headers: { "content-type": served.type } });
  }) as typeof fetch }
});
let secrets = createMemorySecretStore();

beforeEach(() => {
  store = new CrosslineStore(":memory:");
  workspaceId = store.createPrincipalWithWorkspace("user-1", "个人 workspace").workspace.id;
  secrets = createMemorySecretStore();
  served = { body: calendar("Dentist"), type: "text/calendar; charset=utf-8" };
  fetched.length = 0;
  store.savePlanVersion({ id: "plan-1", ownerId: "user-1", workspaceId, version: 1, status: "current", payload: { blocks: [] } });
});
afterEach(() => store.close());

test("a link is read once before it is kept; the ledger holds the label and host, the secret store the link", async () => {
  const added = await addSubscription(store, workspaceId, deps(), { link: LINK, label: "", timeZone: "America/Chicago" });
  expect(added).toMatchObject({ state: "added", events: 1, subscription: { label: "Home", host: "p01-caldav.icloud.com", lastEvents: 1 } });
  // What it read, for the page to show at once (2026-11-28): the next events, title and start.
  expect(added.state === "added" && added.sample).toEqual([{ title: "Dentist", start: expect.stringMatching(/^2026-10-14T15:00/) }]);
  expect(fetched).toEqual(["https://p01-caldav.icloud.com/published/2/SECRET-TOKEN"]);
  const raw = store.getSetting(workspaceId, CALENDAR_SUBSCRIPTIONS_SETTING) ?? "";
  expect(raw).not.toContain("SECRET-TOKEN");
  const id = readSubscriptions(raw)[0]!.id;
  expect(await secrets.read(workspaceId, `ical-${id}`)).toBe("https://p01-caldav.icloud.com/published/2/SECRET-TOKEN");
});

test("a link that is not https, or that opens something other than a calendar, is refused and nothing is kept", async () => {
  expect(await addSubscription(store, workspaceId, deps(), { link: "http://example.com/a.ics", label: "", timeZone: "UTC" })).toMatchObject({ state: "blocked", code: "ICAL_LINK_INVALID" });
  served = { body: "<html>login</html>", type: "text/plain" };
  expect(await addSubscription(store, workspaceId, deps(), { link: LINK, label: "", timeZone: "UTC" })).toMatchObject({ state: "blocked", code: "ICAL_READ_FAILED" });
  served = { body: "x", type: "text/html" };
  expect(await addSubscription(store, workspaceId, deps(), { link: LINK, label: "", timeZone: "UTC" })).toMatchObject({ state: "blocked", code: "ICAL_READ_FAILED" });
  expect(store.getSetting(workspaceId, CALENDAR_SUBSCRIPTIONS_SETTING)).toBeUndefined();
});

test("a subscription's events reach the plan through the ordinary sync, follow the calendar, and leave when it is removed", async () => {
  await addSubscription(store, workspaceId, deps(), { link: LINK, label: "家里的日历", timeZone: "America/Chicago" });
  const sync = createGraphSync(store, workspaceId, { sources: () => subscriptionSources(store, workspaceId, deps(), () => "America/Chicago"),
    timeZone: "America/Chicago", now: () => new Date("2026-10-14T12:00:00Z") });
  const blocks = () => (store.listPlanVersions(workspaceId)[0]!.payload as { blocks: Array<{ title: string; start: string; source: string; sourceKey?: string }> }).blocks;
  expect(await sync()).toMatchObject({ state: "synced", changes: 1 });
  expect(blocks()).toEqual([expect.objectContaining({ title: "Dentist", start: "10:00", source: "家里的日历" })]);
  // Every read is the whole calendar: a renamed event replaces the old one rather than piling up beside it.
  served = { body: calendar("Dentist (moved room)"), type: "text/calendar" };
  await sync();
  expect(blocks().map((block) => block.title)).toEqual(["Dentist (moved room)"]);
  const id = readSubscriptions(store.getSetting(workspaceId, CALENDAR_SUBSCRIPTIONS_SETTING))[0]!.id;
  expect(removeSubscription(store, workspaceId, secrets, id)).toBe(true);
  expect(blocks()).toEqual([]);
  expect(await secrets.read(workspaceId, `ical-${id}`)).toBeUndefined();
});

test("a link that stops opening keeps its events in the plan and says why on the subscription", async () => {
  await addSubscription(store, workspaceId, deps(), { link: LINK, label: "", timeZone: "UTC" });
  const sync = createGraphSync(store, workspaceId, { sources: () => subscriptionSources(store, workspaceId, deps(), () => "UTC"),
    timeZone: "UTC", now: () => new Date("2026-10-14T12:00:00Z") });
  await sync();
  served = { body: "gone", type: "text/html" };
  expect(await sync()).toMatchObject({ state: "blocked", code: "ICAL_READ_FAILED" });
  expect((store.listPlanVersions(workspaceId)[0]!.payload as { blocks: unknown[] }).blocks).toHaveLength(1);
  expect(readSubscriptions(store.getSetting(workspaceId, CALENDAR_SUBSCRIPTIONS_SETTING))[0]!.lastError).toContain("读不到这个链接");
});

test("the Outlook calendars a linked computer sent are read like a subscription: whole each time, kept as sent, under the computer's key", async () => {
  const key = "home-account.tenant:AAMkCalendarId";
  const send = (title: string) => store.setSetting(workspaceId, DEVICE_CALENDAR_SETTING, JSON.stringify({ readAt: "2026-10-14T11:00:00.000Z",
    sources: [{ key, label: "日历 · kyan47", events: [{ id: "AAMkEvent1", iCalUid: "uid-1", title, start: "2026-10-14T19:00:00.0000000", end: "2026-10-14T20:00:00.0000000", location: "CS 1240" }] }] }));
  expect(hasDeviceCalendar(store, workspaceId)).toBe(false);
  send("ECE 552");
  expect(hasDeviceCalendar(store, workspaceId)).toBe(true);
  const sync = createGraphSync(store, workspaceId, { sources: () => deviceCalendarSources(store, workspaceId), timeZone: "America/Chicago",
    now: () => new Date("2026-10-14T12:00:00Z") });
  const blocks = () => (store.listPlanVersions(workspaceId)[0]!.payload as { blocks: Array<Record<string, unknown>> }).blocks;
  expect(await sync()).toMatchObject({ state: "synced", changes: 1 });
  expect(blocks()).toEqual([expect.objectContaining({ id: "graph_calendar:AAMkEvent1", title: "ECE 552", start: "14:00", end: "15:00", source: "日历 · kyan47",
    sourceKey: key, location: "CS 1240", readOnly: true })]);
  // The next send replaces the last; the sync takes it whole, so the old title does not stay beside the new one.
  send("ECE 552 (moved)");
  await sync();
  expect(blocks().map((block) => block.title)).toEqual(["ECE 552 (moved)"]);
  // Nothing new from the computer (it is off): the next pass reads the same events again and changes nothing.
  expect(await sync()).toMatchObject({ state: "synced", changes: 0 });
  expect(blocks()).toHaveLength(1);
});

test("a calendar of an account the hosted site reads itself is not taken from the computer: the site's own read has the same key", () => {
  store.setSetting(workspaceId, DEVICE_CALENDAR_SETTING, JSON.stringify({ readAt: "2026-10-14T11:00:00.000Z", sources: [
    { key: "home-a.tenant:cal-1", label: "日历 · a", events: [] }, { key: "home-b.tenant:cal-2", label: "日历 · b", events: [] }] }));
  store.setSetting(workspaceId, "calendar.graph.read", JSON.stringify([{ id: "home-a.tenant", username: "a@example.edu" }]));
  expect(deviceCalendarSources(store, workspaceId).map((source) => source.key)).toEqual(["home-b.tenant:cal-2"]);
  store.setSetting(workspaceId, "calendar.graph.read", JSON.stringify([{ id: "home-a.tenant", username: "" }, { id: "home-b.tenant", username: "" }]));
  expect(hasDeviceCalendar(store, workspaceId)).toBe(false);
});
