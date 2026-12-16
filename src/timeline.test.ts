import { afterEach, describe, expect, it, vi } from "vitest";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { COMMANDS } from "./commands.js";
import type { ResolvedConfig } from "./config.js";

const config: ResolvedConfig = {
  baseUrl: "https://nextu.studio", token: "mock", tokenSource: "flag", baseUrlSource: "default", warnings: [],
};
const current = { expectedUpdatedAt: 123, clips: [{ position: 0 }, { position: 1 }] };
const patch = {
  expectedUpdatedAt: 123, order: [1, 0],
  clips: [{ position: 1, trimStart: 0, trimEnd: 4, speed: 1.25, subtitleTrim: { start: 0.2 } }],
  bgmTrim: null, bgmFadeIn: 0, bgmFadeOut: 1, bgmVolumeDb: 0, selectedBGMIndex: 0,
};
const updated = { expectedUpdatedAt: 124, clips: [patch.clips[0], current.clips[0]] };
const project = { project: { timeline: current, data: { privateUrl: "do not print this" } } };
const reply = (value: unknown, status = 200) => new Response(JSON.stringify(value), { status });
function setup() {
  const request = vi.fn<typeof fetch>();
  vi.stubGlobal("fetch", request);
  return request;
}
const derive = (timeline: string | boolean, step = "s21_edit") =>
  COMMANDS.derive.run(["id", step], { timeline }, config);

afterEach(() => vi.unstubAllGlobals());

describe("S21 timeline", () => {
  it("reads only the snapshot and encodes the project ID", async () => {
    const request = setup().mockResolvedValueOnce(reply(project));
    const result = await COMMANDS.timeline.run(["a/b"], {}, config);
    expect(request.mock.calls[0][0]).toBe("https://nextu.studio/api/mcp/projects/a%2Fb");
    expect(result.json).toEqual(current);
    expect(JSON.parse(result.text)).toEqual(current);
    expect(result.exitCode).toBe(0);
  });
  it("sends the complete patch once and returns the updated snapshot", async () => {
    const request = setup().mockResolvedValueOnce(reply(project)).mockResolvedValueOnce(reply({ timeline: updated }));
    const result = await derive(JSON.stringify(patch));
    expect(request).toHaveBeenCalledTimes(2);
    const [url, init] = request.mock.calls[1];
    expect(url).toBe("https://nextu.studio/api/mcp/projects/id/derive");
    expect(init?.method).toBe("POST");
    expect(JSON.parse(String(init?.body))).toEqual({ step: "s21_edit", timeline: patch });
    expect(result.exitCode).toBe(0);
    expect(result.json).toEqual({ timeline: updated });
    expect(JSON.parse(result.text)).toEqual(updated);
  });
  it("accepts a UTF-8 file with a byte order mark", async () => {
    const dir = await mkdtemp(join(tmpdir(), "nextu-timeline-"));
    try {
      const path = join(dir, "timeline.json");
      await writeFile(path, "\uFEFF" + JSON.stringify(patch));
      setup().mockResolvedValueOnce(reply(project)).mockResolvedValueOnce(reply({ timeline: updated }));
      expect((await derive("@" + path)).exitCode).toBe(0);
    } finally {
      await rm(dir, { recursive: true });
    }
  });
  it("fails before sending malformed flags or using another step", async () => {
    const request = setup();
    for (const value of [true, false, "", "null", "[]", "{}", "{", '{"expectedUpdatedAt":"123"}']) {
      expect((await derive(value)).exitCode).toBe(1);
    }
    expect((await derive(JSON.stringify(patch), "s18_music")).exitCode).toBe(1);
    expect(request).not.toHaveBeenCalled();
  });
  it("never edits a stale snapshot or an unsupported project", async () => {
    for (const timeline of [undefined, null, updated]) {
      const request = setup().mockResolvedValueOnce(reply({ project: { timeline } }));
      expect((await derive(JSON.stringify(patch))).exitCode).toBe(1);
      expect(request).toHaveBeenCalledTimes(1);
    }
  });
  it("does not retry a concurrent write or accept a missing or unchanged snapshot", async () => {
    for (const response of [reply({}, 409), reply({}), reply({ timeline: current }), reply({ error: "invalid" }, 422)]) {
      const request = setup().mockResolvedValueOnce(reply(project)).mockResolvedValueOnce(response);
      expect((await derive(JSON.stringify(patch))).exitCode).toBe(1);
      expect(request).toHaveBeenCalledTimes(2);
    }
  });
  it("keeps legacy derive without --timeline unchanged", async () => {
    const request = setup().mockResolvedValueOnce(reply({ applied: ["sceneOrder"] }));
    const result = await COMMANDS.derive.run(["id", "s21_edit"], {}, config);
    expect(result.exitCode).toBe(0);
    expect(request).toHaveBeenCalledTimes(1);
    expect(JSON.parse(String(request.mock.calls[0][1]?.body))).toEqual({ step: "s21_edit" });
  });
});
