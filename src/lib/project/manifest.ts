import fs from "node:fs";
import path from "node:path";
import { getOrCreateDefaultProject } from "../db";
import {
  ConstraintOverrideSchema,
  ConstraintSchema,
  EnforcementSchema,
  ProjectManifestSchema,
  type Constraint,
  type ConstraintOverride,
  type Enforcement,
  type ProjectManifest,
} from "./constraint-schema";

export {
  ConstraintOverrideSchema,
  ConstraintSchema,
  EnforcementSchema,
  ProjectManifestSchema,
  type Constraint,
  type ConstraintOverride,
  type Enforcement,
  type ProjectManifest,
};

/**
 * 项目法条（constraints.json）的加载与校验。
 *
 * 为什么规则放文件、不放数据库：
 *   1. 可 diff —— 改一条戒律，git 能看出改了哪个字。这是 prompt 治理的最低门槛。
 *   2. 可复制 —— 换一本书就是复制一个目录。
 *   3. 可让 AI 直接改 —— 不用写迁移脚本。
 *   4. 可被外部工具消费 —— 将来 MCP Server 直接读它。
 *
 * 数据库里放的是**会变的状态**（人物状态、线索状态、run、账本）；
 * 文件里放的是**不变的法则**。这条分界线要守住。
 */

/** 去掉 // 与 /* *\/ 注释，但不动字符串里的内容。JSONC 不引依赖，自己剥。 */
export function stripJsonc(src: string): string {
  let out = "";
  let inString = false;
  let inLine = false;
  let inBlock = false;

  for (let i = 0; i < src.length; i++) {
    const c = src[i];
    const next = src[i + 1];

    if (inLine) {
      if (c === "\n") {
        inLine = false;
        out += c;
      }
      continue;
    }
    if (inBlock) {
      if (c === "*" && next === "/") {
        inBlock = false;
        i++;
      }
      continue;
    }
    if (inString) {
      out += c;
      if (c === "\\") {
        out += src[++i] ?? "";
      } else if (c === '"') {
        inString = false;
      }
      continue;
    }
    if (c === '"') {
      inString = true;
      out += c;
      continue;
    }
    if (c === "/" && next === "/") {
      inLine = true;
      i++;
      continue;
    }
    if (c === "/" && next === "*") {
      inBlock = true;
      i++;
      continue;
    }
    out += c;
  }
  return out;
}

export function manifestPath(): string {
  if (process.env.NOVELHELPER_MANIFEST) {
    return process.env.NOVELHELPER_MANIFEST;
  }
  try {
    const project = getOrCreateDefaultProject();
    if (project.manifest_path) {
      const candidate = path.isAbsolute(project.manifest_path)
        ? project.manifest_path
        : path.join(process.cwd(), project.manifest_path);
      if (fs.existsSync(candidate)) return candidate;
    }
  } catch {
    // DB 尚未初始化时直接走默认路径
  }
  return path.join(process.cwd(), "projects", "starmerc", "constraints.json");
}

/** 扫描 projects/ 目录下可用的 constraints.json（供新建项目时选择）。 */
export function listAvailableManifests(): Array<{ label: string; relPath: string }> {
  const root = path.join(process.cwd(), "projects");
  if (!fs.existsSync(root)) return [];
  const entries = fs.readdirSync(root, { withFileTypes: true });
  const out: Array<{ label: string; relPath: string }> = [];
  for (const e of entries) {
    if (!e.isDirectory()) continue;
    const file = path.join(root, e.name, "constraints.json");
    if (fs.existsSync(file)) {
      out.push({
        label: e.name,
        relPath: path.posix.join("projects", e.name, "constraints.json"),
      });
    }
  }
  return out;
}

type CacheEntry = { path: string; mtimeMs: number; manifest: ProjectManifest };

declare global {
  // eslint-disable-next-line no-var
  var __novelManifestCache: CacheEntry | undefined;
}

/**
 * 按 mtime 缓存：改了文件立刻生效，不用重启进程。
 * 这对"边写书边调规则"的工作流是刚需。
 */
export function loadManifest(): ProjectManifest {
  const file = manifestPath();
  const stat = fs.statSync(file);
  const cached = globalThis.__novelManifestCache;
  if (cached && cached.path === file && cached.mtimeMs === stat.mtimeMs) {
    return cached.manifest;
  }

  const raw = fs.readFileSync(file, "utf-8");
  let json: unknown;
  try {
    json = JSON.parse(stripJsonc(raw));
  } catch (e) {
    throw new Error(
      `constraints.json 不是合法 JSON：${e instanceof Error ? e.message : String(e)}\n路径：${file}`,
    );
  }

  const parsed = ProjectManifestSchema.safeParse(json);
  if (!parsed.success) {
    const issues = parsed.error.issues
      .map((i) => `${i.path.join(".") || "(root)"}: ${i.message}`)
      .join("\n  ");
    throw new Error(`constraints.json 校验失败：\n  ${issues}\n路径：${file}`);
  }

  globalThis.__novelManifestCache = {
    path: file,
    mtimeMs: stat.mtimeMs,
    manifest: parsed.data,
  };
  return parsed.data;
}

/**
 * 挑出本章相关的约束。
 * 全塞进去会把上下文撑爆，也会稀释注意力——按作用域过滤是必要的省钱手段。
 */
export function activeConstraints(
  manifest: ProjectManifest,
  characterNames: string[],
): Constraint[] {
  return manifest.constraints.filter((c) => {
    if (c.scope === "character") return characterNames.includes(c.subject ?? "");
    return true; // world / chapter / text 全量
  });
}

export function findConstraint(id: string): Constraint | undefined {
  return loadManifest().constraints.find((c) => c.id === id);
}

export type StructureCardInput = {
  id: string;
  version: string;
  meta: { name: string; tags: string[] };
  conflictsWith: string[];
  chapterPatterns: Array<{ id: string; name: string; beatFlow: string[]; guidance: string }>;
  constraints: Constraint[];
};

export type MergeLogEntry = {
  constraintId: string;
  source: string;
  layer: "structure-card" | "project" | "volume-policy" | "chapter-override";
  action: "added" | "overridden" | "disabled";
  detail: string;
};

export type ResolvedConstraints = {
  constraints: Constraint[];
  chapterPatterns: Array<{
    cardId: string;
    cardName: string;
    id: string;
    name: string;
    beatFlow: string[];
    guidance: string;
  }>;
  mergeLog: MergeLogEntry[];
  warnings: string[];
};

/**
 * 四级确定性约束合并器（对应 design.md §12.3）：
 *   ① 外部 Structure Card 展开（带命名空间前缀 <cardId>:<ruleId>）
 *   ② 项目自有 constraints.json（含项目级 overrides）
 *   ③ 卷合同 policy
 *   ④ 章契约 override（作者显式豁免，最高优先级）
 *
 * 性质：确定性、可审计（输出 mergeLog）、LLM 不可改写。
 */
export function resolveEffectiveConstraints(args: {
  manifest: ProjectManifest;
  structureCards?: StructureCardInput[];
  volumePolicies?: ConstraintOverride[];
  chapterOverrides?: ConstraintOverride[];
  characterNames: string[];
}): ResolvedConstraints {
  const map = new Map<string, Constraint>();
  const mergeLog: MergeLogEntry[] = [];
  const warnings: string[] = [];
  const chapterPatterns: ResolvedConstraints["chapterPatterns"] = [];

  const cards = args.structureCards ?? [];

  // 语义冲突静态检查（挂载多张结构卡时提前预警）
  for (let i = 0; i < cards.length; i++) {
    for (let j = i + 1; j < cards.length; j++) {
      const a = cards[i];
      const b = cards[j];
      const hit =
        a.conflictsWith.some((t) => b.meta.tags.includes(t) || t === b.id) ||
        b.conflictsWith.some((t) => a.meta.tags.includes(t) || t === a.id);
      if (hit) {
        warnings.push(`结构卡「${a.meta.name}」与「${b.meta.name}」存在声明冲突，请检查规则兼容性`);
      }
    }
  }

  // ① 展开外部结构卡（加命名空间前缀，天然避免 id 碰撞且可追溯来源）
  for (const card of cards) {
    for (const p of card.chapterPatterns) {
      chapterPatterns.push({
        cardId: card.id,
        cardName: card.meta.name,
        ...p,
      });
    }
    for (const c of card.constraints) {
      const namespacedId = `${card.id}:${c.id}`;
      map.set(namespacedId, { ...c, id: namespacedId });
      mergeLog.push({
        constraintId: namespacedId,
        source: `${card.id}@${card.version}`,
        layer: "structure-card",
        action: "added",
        detail: `来自结构卡「${card.meta.name}」（${c.severity}/${c.onViolation}）`,
      });
    }
  }

  // ② 项目自有 constraints.json（世界法条优先级高于外部结构卡）
  for (const c of args.manifest.constraints) {
    map.set(c.id, { ...c });
    mergeLog.push({
      constraintId: c.id,
      source: `manifest@v${args.manifest.version}`,
      layer: "project",
      action: "added",
      detail: `项目法条（${c.severity}/${c.onViolation}）`,
    });
  }

  const applyOverrides = (
    list: ConstraintOverride[] | undefined,
    layer: "project" | "volume-policy" | "chapter-override",
  ) => {
    if (!list?.length) return;
    for (const ov of list) {
      const current = map.get(ov.constraintId);
      if (!current) {
        warnings.push(`覆盖目标约束「${ov.constraintId}」不存在（layer=${layer}），已忽略`);
        continue;
      }
      if (ov.action === "disable") {
        map.delete(ov.constraintId);
        mergeLog.push({
          constraintId: ov.constraintId,
          source: ov.by,
          layer,
          action: "disabled",
          detail: ov.reason ? `已关闭：${ov.reason}` : "已关闭",
        });
      } else {
        const next: Constraint = {
          ...current,
          severity: ov.severity ?? current.severity,
          onViolation: ov.onViolation ?? current.onViolation,
        };
        map.set(ov.constraintId, next);
        mergeLog.push({
          constraintId: ov.constraintId,
          source: ov.by,
          layer,
          action: "overridden",
          detail:
            `${current.severity}/${current.onViolation} → ${next.severity}/${next.onViolation}` +
            (ov.reason ? `（${ov.reason}）` : ""),
        });
      }
    }
  };

  // ②b 项目级 overrides（允许关闭/降级某条外部结构卡规则而不改卡文件）
  applyOverrides(args.manifest.overrides, "project");
  // ③ 卷级 policy
  applyOverrides(args.volumePolicies, "volume-policy");
  // ④ 章级显式 override（最高优先级）
  applyOverrides(args.chapterOverrides, "chapter-override");

  const constraints = [...map.values()].filter((c) => {
    if (c.scope === "character") return args.characterNames.includes(c.subject ?? "");
    return true;
  });

  return { constraints, chapterPatterns, mergeLog, warnings };
}
