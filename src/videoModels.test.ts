import { afterEach, describe, expect, it, vi } from "vitest";
import { COMMANDS } from "./commands.js";
import type { ResolvedConfig } from "./config.js";

const config: ResolvedConfig = {
  baseUrl: "https://nextu.studio", token: "mock", tokenSource: "flag", baseUrlSource: "default", warnings: [],
};
const settings = COMMANDS["set-settings"].run;
afterEach(() => { vi.unstubAllGlobals(); });

describe("reference video models", () => {
  it.each([["happywan", "720p"], ["happywan", "1080p"], ["muse2", "720p"]])(
    "sends %s at %s to the project endpoint", async (videoModel, videoResolution) => {
      const send = vi.fn(async (_url: string, _init: RequestInit) =>
        new Response(JSON.stringify({ updated: ["videoModel", "videoResolution"] })));
      vi.stubGlobal("fetch", send);
      const reply = await settings(["test"], { "video-model": videoModel, "video-res": videoResolution }, config);
      expect(reply.exitCode).toBe(0);
      const [url, init] = send.mock.calls[0];
      expect(String(url)).toContain("/api/mcp/projects/test");
      expect(init.method).toBe("PATCH");
      expect(JSON.parse(String(init.body))).toEqual({ settings: { videoModel, videoResolution } });
    });
  it("reports the server rejection for Muse 1080p without a retry", async () => {
    const send = vi.fn(async () => new Response(JSON.stringify({ details: ["Muse Video 2.0 僅支援 720p。"] }), { status: 422 }));
    vi.stubGlobal("fetch", send);
    const reply = await settings(["test"], { "video-model": "muse2", "video-res": "1080p" }, config);
    expect(reply.exitCode).toBe(1);
    expect(reply.text).toContain("720p");
    expect(send).toHaveBeenCalledTimes(1);
  });
  it("does not send partial settings when a video flag has no value", async () => {
    const send = vi.fn();
    vi.stubGlobal("fetch", send);
    for (const flag of ["video-model", "video-res"]) {
      const reply = await settings(["test"], { direction: "imagePromo", [flag]: true }, config);
      expect(reply.exitCode).toBe(1);
    }
    expect(send).not.toHaveBeenCalled();
  });
  it("does not advise buying credits when a model is unavailable", async () => {
    vi.stubGlobal("fetch", async () => new Response(JSON.stringify({
      balance: 5000, sufficient: false, warnings: ["模型暫未開放"],
    })));
    const plan = await COMMANDS.plan.run(["test"], {}, config);
    expect(plan.text).toContain("模型暫未開放");
    expect(plan.text).not.toContain("購買");
  });
  it("retains the server model options in JSON", async () => {
    const data = { videoModels: ["muse2"], videoModelOptions: { muse2: { pointsPerSecond: { "720p": 10 } } } };
    vi.stubGlobal("fetch", async () => new Response(JSON.stringify(data)));
    expect((await COMMANDS.options.run([], {}, config)).json).toEqual(data);
  });
});
