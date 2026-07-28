/**
 * 極簡 argv 解析（零相依）。慣例：positionals 在前、flags 在後。
 *   --key value   --key=value   --flag(→true)   --no-flag(→false)   -h(→help)
 *   '--' 之後全視為 positional。
 * 註：無 schema，故「--key 後面接的是另一個長 flag(--x)、-h、或已無 token」→ 視 --key 為布林 true；
 *     否則（含以單一 '-' 開頭的值，如 "-50% 特價"、負數 "-5"）都當作 --key 的值——避免這類
 *     行銷文案 / 負數被當布林靜默吞掉。我們的指令沒有「吃值的單破折號短旗標」，故安全。
 */
export interface ParsedArgs {
  positionals: string[];
  flags: Record<string, string | boolean>;
}

export function parseArgs(argv: string[]): ParsedArgs {
  const positionals: string[] = [];
  const flags: Record<string, string | boolean> = {};
  let rest = false;

  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (rest) {
      positionals.push(a);
      continue;
    }
    if (a === "--") {
      rest = true;
      continue;
    }
    if (a === "-h") {
      flags.help = true;
      continue;
    }
    if (a.startsWith("--")) {
      let key = a.slice(2);
      const eq = key.indexOf("=");
      if (eq >= 0) {
        const val = key.slice(eq + 1);
        key = key.slice(0, eq);
        flags[key] = val;
        continue;
      }
      if (key.startsWith("no-")) {
        flags[key.slice(3)] = false;
        continue;
      }
      const next = argv[i + 1];
      // 只有下一個 token 是「另一個長 flag(--x) / -h / 已無 token」才視為布林；其餘（含以單一
      // '-' 開頭的值，如 "-50% 特價"、負數 "-5"）都當作此 flag 的值，避免靜默吞值。
      if (next !== undefined && next !== "-h" && !next.startsWith("--")) {
        flags[key] = next;
        i++;
      } else {
        flags[key] = true;
      }
      continue;
    }
    positionals.push(a);
  }

  return { positionals, flags };
}

/** 只在 flag 是字串時回傳（布林/缺省 → undefined），避免把 `--name`(誤成布林) 當值。 */
export function strFlag(flags: Record<string, string | boolean>, ...keys: string[]): string | undefined {
  for (const k of keys) {
    const v = flags[k];
    if (typeof v === "string") return v;
  }
  return undefined;
}

/** 布林 flag：--flag / --no-flag / --flag=true|false；未給回 undefined。 */
export function boolFlag(flags: Record<string, string | boolean>, ...keys: string[]): boolean | undefined {
  for (const k of keys) {
    const v = flags[k];
    if (typeof v === "boolean") return v;
    if (typeof v === "string") {
      if (/^(true|1|yes)$/i.test(v)) return true;
      if (/^(false|0|no)$/i.test(v)) return false;
    }
  }
  return undefined;
}

/** 數字 flag；非數字回 undefined（'null' 字面 → null 供清除）。 */
export function numFlag(
  flags: Record<string, string | boolean>,
  ...keys: string[]
): number | null | undefined {
  for (const k of keys) {
    const v = flags[k];
    if (typeof v === "string") {
      if (v.toLowerCase() === "null") return null;
      const n = Number(v);
      if (Number.isFinite(n)) return n;
    }
  }
  return undefined;
}
