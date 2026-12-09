// `tool.cookies` — export cookies (including httpOnly) for the site
// open in the target Agent Window tab, via CDP `Network.getCookies`.
//
// Red-line (design §6, same sandbox as `tool.evaluate`): the target tab
// resolves through `resolveTargetTab` + `enforceAgentWindow`, so only
// sites the human has explicitly handed to the agent can be exported —
// never arbitrary user tabs. The query is scoped to the tab's own URL,
// which keeps the export from widening into a browser-wide token-exfil
// window. The CDP runner is the session-scoped RAII instance injected by
// the dispatcher (no direct `new ChromiumCdp()` here).
//
// Errors: RPC-level (`not_found / invalid_params / permission_denied /
// cancelled / cdp_failed`) are returned as `RpcError`.

import type { SessionManager } from "@/session-manager/manager";
import type { CookiesParams, CookiesResult, RpcError } from "@/transport/types";
import {
  type CdpRunner,
  type ChromeTabsApi,
  enforceAgentWindow,
  isRpcError,
  lookupSession,
  type ResolvedTargetTab,
  resolveTargetTab,
} from "./shared";

export interface CookiesDeps {
  cdp: CdpRunner;
  tabsApi: ChromeTabsApi;
  signal?: AbortSignal;
}

interface CdpCookie {
  name: string;
  value: string;
  domain: string;
  path: string;
  expires?: number;
  httpOnly?: boolean;
  secure?: boolean;
  sameSite?: number | string;
}

interface NetworkGetCookiesReply {
  cookies?: CdpCookie[];
}

const SAME_SITE: Record<number | string, string | undefined> = {
  0: undefined,
  1: "NoRestrictions",
  2: "Lax",
  3: "Strict",
};

function toWireCookie(c: CdpCookie) {
  return {
    name: c.name,
    value: c.value,
    domain: c.domain,
    path: c.path,
    expires: typeof c.expires === "number" ? c.expires : undefined,
    http_only: c.httpOnly === true,
    secure: c.secure === true,
    same_site:
      SAME_SITE[c.sameSite ?? 0] ?? (typeof c.sameSite === "string" ? c.sameSite : undefined),
  };
}

export async function handleCookies(
  manager: SessionManager,
  params: CookiesParams,
  deps: CookiesDeps,
): Promise<CookiesResult | RpcError> {
  if (!params || typeof params.session_id !== "string" || params.session_id.length === 0) {
    return { code: "invalid_params", message: "cookies requires a session_id" };
  }
  const ctxOrErr = lookupSession(manager, params, "cookies");
  if (isRpcError(ctxOrErr)) return ctxOrErr;
  const ctx = ctxOrErr;
  if (deps.signal?.aborted) {
    return { code: "cancelled", message: "cookies aborted" };
  }
  const target: ResolvedTargetTab | RpcError = await resolveTargetTab(
    manager,
    ctx,
    params.tab_id,
    deps.tabsApi,
  );
  if (isRpcError(target)) return target;
  const denied = enforceAgentWindow(ctx, target, "cookies");
  if (denied) return denied;

  const url = target.url ?? "";
  if (!/^https?:/i.test(url)) {
    return { code: "invalid_params", message: `cookies requires an http(s) tab url, got ${url}` };
  }

  try {
    // Scoped to the tab's own URL — the export cannot be widened.
    const reply = await deps.cdp.send<NetworkGetCookiesReply>(
      target.tabId,
      "Network.getCookies",
      { urls: [url] },
      deps.signal,
    );
    const cookies = (reply?.cookies ?? []).map(toWireCookie);
    return { tab_id: target.tabId, url, cookies };
  } catch (err) {
    return {
      code: "cdp_failed",
      message: err instanceof Error ? err.message : String(err),
    };
  }
}
