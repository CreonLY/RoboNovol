import fs from "node:fs";
import path from "node:path";
import { z } from "zod";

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

const EnforcementSchema = z.discriminatedUnion("type", [
  z.object({
    type: z.literal("reference"),
    collection: z.enum(["characters", "threads"]),
    field: z.string().min(1),
  }),
  z.object({
    type: z.literal("numeric_range"),
    field: z.enum(["wordCount", "beats"]),
    min: z.number(),
    max: z.number(),
  }),
  z.object({
    type: z.literal("forbidden_pattern"),
    patterns: z.array(z.string().min(1)).min(1),
    flags: z.string().default(""),
  }),
  z.object({
    type: z.literal("llm_rubric"),
    rubric: z.string().min(10),
  }),
]);

export const ConstraintSchema = z
  .object({
    id: z
      .string()
      .regex(/^[a-z0-9-]+$/, "id 只能用小写字母、数字和连字符"),
    name: z.string().min(1),
    scope: z.enum(["world", "character", "chapter", "text"]),
    subject: z.string().optional(),
    statement: z.string().min(4),
    cost: z
      .object({
        baseline: z.string().default(""),
        violation: z.string().min(4),
        escalation: z.string().min(4),
      })
      .optional(),
    enforcement: EnforcementSchema,
    severity: z.enum(["high", "medium", "low"]),
    onViolation: z.enum(["block", "rewrite", "warn"]),
  })
  .superRefine((c, ctx) => {
    if (c.scope === "character" && !c.subject) {
      ctx.addIssue({
        code: "custom",
        path: ["subject"],
        message: "scope 为 character 时必须指定 subject（对应人物名）",
      });
    }
  });

export const ProjectManifestSchema = z
  .object({
    $schema: z.string().optional(),
    projectId: z.string().min(1),
    version: z.number().int().min(1),
    updatedAt: z.string(),
    defaults: z
      .object({
        targetWords: z.object({ min: z.number().int(), max: z.number().int() }),
        /** 情境记忆的存活章数：超过且未被再次提到就过期 */
        memoryTtl: z.number().int().min(1).max(10).default(3),
      })
      .default({ targetWords: { min: 2000, max: 3200 }, memoryTtl: 3 }),
    constraints: z.array(ConstraintSchema).min(1),
  })
  .superRefine((m, ctx) => {
    const seen = new Set<string>();
    for (const c of m.constraints) {
      if (seen.has(c.id)) {
        ctx.addIssue({
          code: "custom",
          path: ["constraints"],
          message: `约束 id 重复：${c.id}`,
        });
      }
      seen.add(c.id);
    }
  });

export type Enforcement = z.infer<typeof EnforcementSchema>;
export type Constraint = z.infer<typeof ConstraintSchema>;
export type ProjectManifest = z.infer<typeof ProjectManifestSchema>;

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
  return (
    process.env.NOVELHELPER_MANIFEST ??
    path.join(process.cwd(), "projects", "yaqing", "constraints.json")
  );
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
