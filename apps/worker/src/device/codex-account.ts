import type { AppServerLines } from "../node/agent";
import { withControl, type ControlRequest, type NodeAccount } from "../node/control";

/**
 * This computer's own Codex sign-in while it is linked (docs/device-mode.md, 登录): the device server answers the installed copy's
 * sign-in page with it — who Codex holds, start a ChatGPT sign-in, cancel it, sign out — as the full supervisor does, so the local
 * `/login` works in device mode too. Each answer uses a short-lived runtime (`withControl`); a ChatGPT sign-in keeps its runtime until
 * the browser finishes (Codex's own callback server lives in it), the page cancels, or 15 minutes pass.
 */
export type DeviceCodexAccount = {
  /** `account/read`'s answer, as the full supervisor returns it: `{ account: { type, email, planType } | null, requiresOpenaiAuth }`. */
  read: () => Promise<Record<string, unknown>>;
  login: () => Promise<{ type: "chatgpt"; loginId: string; authUrl: string }>;
  /** `account/login/cancel`'s answer; undefined when no sign-in is pending. */
  cancel: () => Promise<Record<string, unknown> | undefined>;
  logout: () => Promise<void>;
};

/** Every page and API call of the local web app asks who is signed in; a runtime per question would cost a process start each time. */
const READ_TTL_MS = 30_000;
const LOGIN_TIMEOUT_MS = 15 * 60_000;

export function createDeviceCodexAccount(options: { spawn: () => AppServerLines; onAccount?: (account: NodeAccount) => void;
  loginTimeoutMs?: number }): DeviceCodexAccount {
  let cached: { at: number; value: Record<string, unknown> } | undefined;
  let reading: Promise<Record<string, unknown>> | undefined;
  let starting: Promise<{ type: "chatgpt"; loginId: string; authUrl: string }> | undefined;
  let pending: { loginId: string; authUrl: string; request: ControlRequest; end: () => void } | undefined;

  const remember = (value: Record<string, unknown>) => {
    cached = { at: Date.now(), value };
    options.onAccount?.((value.account as NodeAccount | undefined) ?? null);
    return value;
  };
  const readWith = async (request: ControlRequest) => remember(await request("account/read", { refreshToken: false }));

  const read = () => {
    // While a sign-in is pending the cached answer stands: its completion reads the account itself, the moment the browser finishes.
    if (cached && (pending || Date.now() - cached.at < READ_TTL_MS)) return Promise.resolve(cached.value);
    reading ??= withControl(options.spawn, readWith).finally(() => { reading = undefined; });
    return reading;
  };

  const begin = () => new Promise<{ type: "chatgpt"; loginId: string; authUrl: string }>((resolve, reject) => {
    let mine: typeof pending;
    void withControl(options.spawn, async (request, notified) => {
      const done = notified("account/login/completed");
      const started = await request("account/login/start", { type: "chatgpt", appBrand: "codex", codexStreamlinedLogin: true, useHostedLoginSuccessPage: true });
      if (typeof started.loginId !== "string" || typeof started.authUrl !== "string") throw new Error("CODEX_LOGIN_RESPONSE_INVALID");
      let end = () => {};
      const ended = new Promise<undefined>((settle) => { end = () => settle(undefined); });
      const timer = setTimeout(end, options.loginTimeoutMs ?? LOGIN_TIMEOUT_MS);
      mine = { loginId: started.loginId, authUrl: started.authUrl, request, end };
      pending = mine;
      resolve({ type: "chatgpt", loginId: started.loginId, authUrl: started.authUrl });
      const finished = await Promise.race([done, ended]);
      clearTimeout(timer);
      if (finished?.success === true) await readWith(request);
    }).catch((error: unknown) => { if (!mine) reject(error); })
      .finally(() => { if (mine && pending === mine) pending = undefined; });
  });

  // Asked again while one is pending (「重新打开 ChatGPT 登录页」), the same page is handed back: its callback server is still listening.
  const login = async () => {
    if (pending) return { type: "chatgpt" as const, loginId: pending.loginId, authUrl: pending.authUrl };
    starting ??= begin().finally(() => { starting = undefined; });
    return starting;
  };

  const cancel = async () => {
    const current = pending;
    if (!current) return undefined;
    pending = undefined;
    const result = await current.request("account/login/cancel", { loginId: current.loginId }).catch(() => ({}));
    current.end();
    return result;
  };

  const logout = async () => {
    await cancel();
    await withControl(options.spawn, (request) => request("account/logout", {}));
    remember({ account: null, requiresOpenaiAuth: true });
  };

  return { read, login, cancel, logout };
}
