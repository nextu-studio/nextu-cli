import { describe, it, expect } from "vitest";
import { parseArgs, strFlag, boolFlag, numFlag } from "./args.js";

describe("parseArgs", () => {
  it("positionals + --key value + --key=value", () => {
    const r = parseArgs(["create", "--title", "hi", "--output=copy"]);
    expect(r.positionals).toEqual(["create"]);
    expect(r.flags).toEqual({ title: "hi", output: "copy" });
  });

  it("--flag 布林、--no-flag false", () => {
    const r = parseArgs(["set-inputs", "id1", "--kol", "--no-unboxing-person"]);
    expect(r.positionals).toEqual(["set-inputs", "id1"]);
    expect(r.flags.kol).toBe(true);
    expect(r.flags["unboxing-person"]).toBe(false);
  });

  it("-h → help 布林", () => {
    expect(parseArgs(["-h"]).flags.help).toBe(true);
  });

  it("`--` 之後全視為 positional", () => {
    const r = parseArgs(["save", "id", "s6_copy", "--", "--not-a-flag"]);
    expect(r.positionals).toEqual(["save", "id", "s6_copy", "--not-a-flag"]);
  });

  it("--key 後接另一個長 flag → 前者視為布林", () => {
    const r = parseArgs(["x", "--name", "--kol"]);
    expect(r.flags.name).toBe(true);
    expect(r.flags.kol).toBe(true);
  });

  it("以 '-' 開頭的值不被吞成布林（行銷文案 -50%）", () => {
    const r = parseArgs(["create", "--title", "-50% 特價棒球帽", "--output", "copy"]);
    expect(r.flags.title).toBe("-50% 特價棒球帽");
    expect(r.flags.output).toBe("copy");
  });

  it("負數當值；-h 仍是布林邊界（不被吞為值）", () => {
    const r = parseArgs(["set-settings", "id", "--duration", "-5", "--kol"]);
    expect(r.flags.duration).toBe("-5");
    expect(r.flags.kol).toBe(true);
    const r2 = parseArgs(["x", "--flag", "-h"]);
    expect(r2.flags.flag).toBe(true);
    expect(r2.flags.help).toBe(true);
  });
});

describe("flag helpers", () => {
  it("strFlag 只回字串（布林/缺省→undefined），支援別名", () => {
    expect(strFlag({ a: "x", b: true }, "a")).toBe("x");
    expect(strFlag({ b: true }, "b")).toBeUndefined();
    expect(strFlag({ description: "d" }, "desc", "description")).toBe("d");
    expect(strFlag({}, "a")).toBeUndefined();
  });

  it("boolFlag：布林 / true-字面 / false-字面 / 缺省", () => {
    expect(boolFlag({ k: true }, "k")).toBe(true);
    expect(boolFlag({ k: "true" }, "k")).toBe(true);
    expect(boolFlag({ k: "false" }, "k")).toBe(false);
    expect(boolFlag({ k: "yes" }, "k")).toBe(true);
    expect(boolFlag({}, "k")).toBeUndefined();
  });

  it("numFlag：數字 / null 字面 / 非數字 / 缺省", () => {
    expect(numFlag({ d: "30" }, "d")).toBe(30);
    expect(numFlag({ d: "null" }, "d")).toBeNull();
    expect(numFlag({ d: "abc" }, "d")).toBeUndefined();
    expect(numFlag({}, "d")).toBeUndefined();
  });
});
