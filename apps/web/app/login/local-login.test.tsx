import { renderToStaticMarkup } from "react-dom/server";
import { expect, test } from "vitest";
import { LocalLogin } from "./local-login";

// The owner, 2026-11-29: 退出登录 on an installed copy walked straight back in, because the page enters on any ChatGPT login Codex holds.
test("right after signing out, the installed copy's sign-in page waits for a press and offers another ChatGPT account", () => {
  const held = renderToStaticMarkup(<LocalLogin signedOut />);
  expect(held).toContain("Continue with ChatGPT");
  expect(held).not.toContain("正在检查登录状态");
  expect(held).toContain("换一个 ChatGPT 账号");

  const fresh = renderToStaticMarkup(<LocalLogin />);
  expect(fresh).toContain("正在检查登录状态");
  expect(fresh).not.toContain("换一个 ChatGPT 账号");
});
