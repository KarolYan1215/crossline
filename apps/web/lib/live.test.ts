import { expect, test, vi } from "vitest";
import { CrosslineStore } from "@crossline/db";

vi.mock("server-only", () => ({}));
import { liveToken } from "./live";

test("on one computer any write moves the token, and reading it writes nothing", () => {
  const store = new CrosslineStore(":memory:");
  const ws = store.createPrincipalWithWorkspace("me", "个人").workspace.id;
  const first = liveToken(store, ws);
  expect(liveToken(store, ws)).toBe(first);
  store.setSetting(ws, "schedule.availability", "[]");
  expect(liveToken(store, ws)).not.toBe(first);
  store.close();
});

test("with the change feed (the hosted site) only this account's writes move it", () => {
  const store = new CrosslineStore(":memory:");
  store.installChangeFeed();
  const mine = store.createPrincipalWithWorkspace("me", "个人").workspace.id;
  const theirs = store.createPrincipalWithWorkspace("them", "个人").workspace.id;
  store.setSetting(mine, "schedule.lineShares", "{}");
  const first = liveToken(store, mine);
  expect(first).toMatch(/^f\d+$/);
  store.setSetting(theirs, "schedule.availability", "[]");
  expect(liveToken(store, mine)).toBe(first);
  store.setSetting(mine, "schedule.availability", "[]");
  expect(liveToken(store, mine)).not.toBe(first);
  store.close();
});
