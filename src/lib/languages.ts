import fs from "node:fs";
import path from "node:path";

export type LanguagePackMeta = {
  code: string;
  label: string;
  fileName: string;
};

export type LanguagePack = LanguagePackMeta & {
  messages: Record<string, string>;
};

const SAFE_CODE_RE = /^[a-zA-Z0-9_-]{2,24}$/;
const PRIORITY_ORDER = ["zh", "en"];

export function languagesDir(): string {
  return path.join(process.cwd(), "languages");
}

function readJsonDict(filePath: string): Record<string, string> | null {
  try {
    const raw = fs.readFileSync(filePath, "utf8");
    const parsed = JSON.parse(raw) as unknown;
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return null;
    const out: Record<string, string> = {};
    for (const [k, v] of Object.entries(parsed as Record<string, unknown>)) {
      if (typeof v === "string") out[k] = v;
    }
    return out;
  } catch {
    return null;
  }
}

export function listLanguagePacks(): LanguagePackMeta[] {
  const dir = languagesDir();
  if (!fs.existsSync(dir)) return [];

  const entries = fs.readdirSync(dir, { withFileTypes: true });
  const packs: LanguagePackMeta[] = [];

  for (const ent of entries) {
    if (!ent.isFile() || !ent.name.endsWith(".json")) continue;
    const code = ent.name.slice(0, -5);
    if (!SAFE_CODE_RE.test(code)) continue;
    const dict = readJsonDict(path.join(dir, ent.name));
    if (!dict) continue;
    packs.push({
      code,
      label: dict["lang.name"]?.trim() || code,
      fileName: ent.name,
    });
  }

  packs.sort((a, b) => {
    const ia = PRIORITY_ORDER.indexOf(a.code);
    const ib = PRIORITY_ORDER.indexOf(b.code);
    if (ia !== -1 || ib !== -1) {
      if (ia === -1) return 1;
      if (ib === -1) return -1;
      return ia - ib;
    }
    return a.code.localeCompare(b.code);
  });

  return packs;
}

export function loadLanguagePack(code: string): LanguagePack | null {
  if (!SAFE_CODE_RE.test(code)) return null;
  const fileName = `${code}.json`;
  const filePath = path.join(languagesDir(), fileName);
  if (!fs.existsSync(filePath)) return null;
  const dict = readJsonDict(filePath);
  if (!dict) return null;
  return {
    code,
    label: dict["lang.name"]?.trim() || code,
    fileName,
    messages: dict,
  };
}
