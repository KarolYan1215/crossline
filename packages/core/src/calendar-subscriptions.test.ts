import { expect, test } from "vitest";
import { SUBSCRIPTION_GUIDES, guessSubscriptionGuide } from "./calendar-subscriptions";

test("every subscription guide opens the provider's own https page", () => {
  const hosts: Record<string, RegExp> = { "Google 日历": /^calendar\.google\.com$/, "Outlook（个人）": /^outlook\.live\.com$/,
    "Outlook（工作或学校）": /^outlook\.office\.com$/, "苹果 iCloud": /^www\.icloud\.com$/ };
  for (const guide of SUBSCRIPTION_GUIDES) {
    const url = new URL(guide.url);
    expect(url.protocol).toBe("https:");
    expect(url.hostname).toMatch(hosts[guide.app]!);
  }
});

test("the guide opened first follows the sign-in address, and every guess is one of the guides", () => {
  const cases: Array<[string | undefined, string | undefined]> = [["a@gmail.com", "Google 日历"], ["A@Outlook.com", "Outlook（个人）"], ["a@hotmail.co.uk", "Outlook（个人）"],
    ["a@icloud.com", "苹果 iCloud"], ["a@wisc.edu", "Outlook（工作或学校）"], ["a@mail.tsinghua.edu.cn", "Outlook（工作或学校）"], ["a@ox.ac.uk", "Outlook（工作或学校）"],
    ["a@qq.com", undefined], ["a@education.com", undefined], [undefined, undefined]];
  for (const [email, guide] of cases) expect(guessSubscriptionGuide(email), String(email)).toBe(guide);
  const apps = new Set(SUBSCRIPTION_GUIDES.map((item) => item.app));
  for (const [, guide] of cases) if (guide) expect(apps.has(guide)).toBe(true);
});
