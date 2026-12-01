import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, test, vi } from "vitest";
import { CrosslineStore } from "@crossline/db";

vi.mock("server-only", () => ({}));
const TEST_CTX = { principalId: "test-owner", workspaceId: "test-workspace", role: "owner" as const,
  identity: { provider: "credential" as const, issuer: "test", subject: "test-owner" },
  authMethod: "session" as const, requestId: "test-request" };
vi.mock("../../lib/access-guard", () => ({ requireSessionContext: async () => TEST_CTX }));

describe("settings page", () => {
  // A generous timeout, not a flaky-test workaround: this is the first test in the suite whose module graph
  // pulls in `dexie` (via the `DeviceLeases` card's import of `offline-queue.ts`), and a cold transform of
  // that dependency under full-suite load can run past the 5s default — isolated, it finishes in under 2s.
  test("holds the connections and the model usage, and does not claim measured connector health", async () => {
    globalThis.crosslineStore = new CrosslineStore(":memory:");
    const { default: SettingsPage } = await import("./page");
    const html = renderToStaticMarkup(await SettingsPage({}));
    expect(html).not.toContain("连接器健康");
    expect(html).not.toContain("待授权");
    // Targets nobody has configured are not listed one by one as "not connected": only what can be acted on is shown.
    expect(html).not.toContain("CONNECTOR_NOT_CONFIGURED");
    // One index of five groups (2026-12-01), each old module a part inside one, nothing developer-facing.
    for (const section of ["账户与设备", "连接", "提醒与隐私", "高级", "隐私与屏幕活动", "用量与体检", "规则与指令", "后台任务"]) expect(html).toContain(section);
    for (const id of ["account", "connect", "remind", "advanced"]) expect(html).toContain(`id="st-${id}"`);
    // The old module ids still land: each is an element inside its group.
    for (const id of ["general", "calendar", "notify", "privacy", "energy", "personal", "design", "background", "usage"]) expect(html).toContain(`id="${id}"`);
    // The automation stub is gone; the rarely changed parts are folded under 高级.
    expect(html).not.toContain("自动化与助手");
    expect(html).not.toContain('id="st-automation"');
    expect(html).toMatch(/<details class="st-group" id="usage">/);
    expect(html).toContain("模型用量");
    expect(html).toContain("近 7 天没有模型调用");
    expect(html).not.toMatch(/CROSSLINE_|CODEX_HOME|sidecar|pnpm |scripts\//);
    // The 系统体检 card renders from an empty ledger without inventing numbers.
    expect(html).toContain("系统体检");
    expect(html).toContain("尚无计时完成的任务");
    // The assistant's capabilities, the workflows, the Skill library and the opportunity agent moved to 自动化 (2026-11-10); old links
    // to them are sent on by `MovedToAutomation`, and the settings stub that only pointed there was removed (2026-12-01).
    expect(html).not.toContain("助手做完的结果默认直接生效");
    expect(html).not.toContain('id="skills"');
    // Every card in a long module is one click from the index, and each connection has its tutorial beside its button (2026-10-21).
    for (const anchor of ["#phone", "#mail", "#calendar-subscriptions", "#model", "#energy"]) {
      expect(html).toContain(`href="${anchor}"`);
      expect(html).toContain(`id="${anchor.slice(1)}"`);
    }
    expect(html.indexOf('id="st-account"')).toBeLessThan(html.indexOf('id="st-connect"'));
    expect(html.indexOf('id="st-connect"')).toBeLessThan(html.indexOf('id="st-remind"'));
    expect(html.indexOf('id="st-remind"')).toBeLessThan(html.indexOf('id="st-advanced"'));
    for (const guide of ["接入教程：各家邮箱的授权码与服务器", "接入教程：手机健康数据", "接入教程：Siri「记一下」", "接入教程：各日历的订阅链接"]) expect(html).toContain(guide);
    globalThis.crosslineStore.close();
    globalThis.crosslineStore = undefined;
  }, 20000);

  test("shows model use by function and by model (D19: the person can choose the model, so its name is shown)", async () => {
    const store = new CrosslineStore(":memory:");
    globalThis.crosslineStore = store;
    store.saveModelUsage({ workspaceId: TEST_CTX.workspaceId, skill: "crossline:crossline-onboarding", tier: "top", model: "gpt-5.6-sol", effort: "medium",
      spendMode: "normal", threadId: "t", ok: true, errorCode: "", repairs: 1, turns: 2, inputTokens: 12_000, cachedInputTokens: 0, outputTokens: 3_000,
      reasoningTokens: 500, totalTokens: 15_000, durationMs: 420_000, at: new Date().toISOString() });
    const { default: SettingsPage } = await import("./page");
    const html = renderToStaticMarkup(await SettingsPage({}));
    expect(html).toContain("访谈");
    expect(html).toContain("按模型的 tokens");
    expect(html).toContain("gpt-5.6-sol");
    // Settings → 模型: a default per slot, set beside the interview's box too.
    expect(html).toContain('id="model-choice"');
    for (const slot of ["整理层", "调研层", "其他 Skill"]) expect(html).toContain(slot);
    expect(html).toContain("15k tokens");
    expect(html).toContain("最长 420 秒");
    store.close();
    globalThis.crosslineStore = undefined;
  }, 20000);
});
