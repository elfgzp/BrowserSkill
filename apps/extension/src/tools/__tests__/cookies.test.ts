import { describe, expect, it, vi } from "vitest";
import { SessionManager } from "@/session-manager/manager";
import { type CdpRunner, createStubCdpRunner } from "@/tools/shared";
import { handleCookies } from "../cookies";

function fakeAgentWindow(ids: number[]) {
  let i = 0;
  return {
    create: vi.fn(async () => {
      const id = ids[i++];
      if (id === undefined) throw new Error("ran out of fake ids");
      return { windowId: id, initialTabIds: [] };
    }),
    remove: vi.fn(async () => {}),
    ensureActiveTab: vi.fn(async () => 1),
  };
}

function makeFakeCdp(opts: { url?: string; cookies?: unknown[] } = {}) {
  const sent: Array<{ tabId: number; method: string; params?: object }> = [];
  const send = vi.fn(async (tabId: number, method: string, params?: object) => {
    sent.push({ tabId, method, params });
    if (method === "Network.getCookies") return { cookies: opts.cookies ?? [] };
    throw new Error(`unexpected CDP call ${method}`);
  });
  const cdp: CdpRunner = createStubCdpRunner({
    send: send as unknown as <T = unknown>(
      tabId: number,
      method: string,
      params?: object,
    ) => Promise<T>,
    trackSessionTab: vi.fn(),
  });
  const tabsApi = {
    get: vi.fn(async (tabId: number) => ({
      id: tabId,
      windowId: 100,
      active: true,
      url: opts.url ?? "https://example.com/page",
    }) as chrome.tabs.Tab),
    query: vi.fn(async () => [
      { id: 4, windowId: 100, active: true, url: opts.url ?? "https://example.com/page" } as chrome.tabs.Tab,
    ]),
  };
  return { cdp, tabsApi, sent };
}

describe("handleCookies", () => {
  it("rejects a missing session_id as invalid_params", async () => {
    const sm = new SessionManager({ agentWindow: fakeAgentWindow([100]) });
    const fake = makeFakeCdp();
    const res = await handleCookies(sm, { session_id: "" }, { cdp: fake.cdp, tabsApi: fake.tabsApi });
    expect(res).toMatchObject({ code: "invalid_params" });
  });

  it("rejects a non-http(s) tab url", async () => {
    const sm = new SessionManager({ agentWindow: fakeAgentWindow([100]) });
    await sm.start("aa11");
    const fake = makeFakeCdp({ url: "chrome://settings" });
    const res = await handleCookies(
      sm,
      { session_id: "aa11" },
      { cdp: fake.cdp, tabsApi: fake.tabsApi },
    );
    expect(res).toMatchObject({ code: "invalid_params" });
    expect(fake.sent).toHaveLength(0);
  });

  it("exports httpOnly cookies scoped to the tab's own URL", async () => {
    const sm = new SessionManager({ agentWindow: fakeAgentWindow([100]) });
    await sm.start("aa11");
    const fake = makeFakeCdp({
      url: "https://example.com/page",
      cookies: [
        {
          name: "SID",
          value: "v",
          domain: ".example.com",
          path: "/",
          httpOnly: true,
          secure: true,
          sameSite: 2,
        },
      ],
    });
    const res = await handleCookies(
      sm,
      { session_id: "aa11" },
      { cdp: fake.cdp, tabsApi: fake.tabsApi },
    );
    if ("code" in res) throw new Error(`unexpected error: ${JSON.stringify(res)}`);
    expect(res.url).toBe("https://example.com/page");
    expect(res.cookies).toHaveLength(1);
    expect(res.cookies[0]).toMatchObject({
      name: "SID",
      value: "v",
      http_only: true,
      secure: true,
      same_site: "Lax",
    });
    expect(fake.sent).toEqual([
      {
        tabId: 4,
        method: "Network.getCookies",
        params: { urls: ["https://example.com/page"] },
      },
    ]);
  });
});
