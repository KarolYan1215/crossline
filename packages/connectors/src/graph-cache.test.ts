import { mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { randomBytes } from "node:crypto";
import { afterEach, expect, test } from "vitest";
import { graphCachePlugin } from "./index";

const dirs: string[] = [];
afterEach(() => { for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true }); });

test("on a Linux server the Microsoft sign-ins are one encrypted file under the data dir, and refused without a key", async () => {
  const dir = mkdtempSync(path.join(tmpdir(), "graph-cache-"));
  dirs.push(dir);
  const env = { CROSSLINE_SECRET_KEY: randomBytes(32).toString("base64"), CROSSLINE_DATA_DIR: dir };
  const plugin = await graphCachePlugin(undefined, "linux", env);
  let held = "";
  const cache = { deserialize: (text: string) => { held = text; }, serialize: () => JSON.stringify({ Account: { a: { username: "person@example.com" } } }) };
  await plugin.afterCacheAccess({ cacheHasChanged: true, tokenCache: cache } as never);
  const file = path.join(dir, "secrets", "_machine", "msal-graph-cache.enc");
  expect(readdirSync(path.dirname(file))).toEqual(["msal-graph-cache.enc"]);
  expect(readFileSync(file).toString("latin1")).not.toContain("person@example.com");
  await (await graphCachePlugin(undefined, "linux", env)).beforeCacheAccess({ cacheHasChanged: false, tokenCache: cache } as never);
  expect(held).toContain("person@example.com");
  await expect(graphCachePlugin(undefined, "linux", { CROSSLINE_DATA_DIR: dir })).rejects.toThrow("GRAPH_CACHE_NEEDS_SECRET_KEY");
});

test("on the hosted site each workspace has its own cache: one account's sign-in is never read for another", async () => {
  const slots = new Map<string, string>();
  const store = { read: async (workspaceId: string, name: string) => slots.get(`${workspaceId}/${name}`),
    write: async (workspaceId: string, name: string, value: string) => { slots.set(`${workspaceId}/${name}`, value); },
    remove: (workspaceId: string, name: string) => { slots.delete(`${workspaceId}/${name}`); } };
  const signedIn = { deserialize: () => undefined, serialize: () => JSON.stringify({ Account: { a: { username: "a@example.edu" } } }) };
  await (await graphCachePlugin(undefined, "linux", {}, { store, workspaceId: "ws_a" })).afterCacheAccess({ cacheHasChanged: true, tokenCache: signedIn } as never);
  expect([...slots.keys()]).toEqual(["ws_a/msal-graph-cache"]);
  let heldByB: string | undefined;
  await (await graphCachePlugin(undefined, "linux", {}, { store, workspaceId: "ws_b" }))
    .beforeCacheAccess({ cacheHasChanged: false, tokenCache: { deserialize: (text: string) => { heldByB = text; } } } as never);
  expect(heldByB).toBeUndefined();
  let heldByA = "";
  await (await graphCachePlugin(undefined, "linux", {}, { store, workspaceId: "ws_a" }))
    .beforeCacheAccess({ cacheHasChanged: false, tokenCache: { deserialize: (text: string) => { heldByA = text; } } } as never);
  expect(heldByA).toContain("a@example.edu");
  // The machine's slot is not touched, and no CROSSLINE_SECRET_KEY is asked for beyond the store's own.
  expect(slots.has("_machine/msal-graph-cache")).toBe(false);
});
