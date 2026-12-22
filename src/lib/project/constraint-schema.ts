import { z } from "zod";

/**
 * 约束与项目法条的纯契约定义（零 Node.js 依赖，前后端安全共享）。
 *
 * 与 manifest.ts（含 node:fs 磁盘加载与 mtime 缓存）分离，避免客户端组件引用
 * 共享契约常量时把 node:fs 打进浏览器 bundle。
 */

export const EnforcementSchema = z.discriminatedUnion("type", [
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

/** 卷 policy / 章 override / 项目级裁剪契约（对应 design.md §12.3） */
export const ConstraintOverrideSchema = z.object({
  constraintId: z.string().min(1),
  action: z.enum(["override", "disable"]).default("override"),
  severity: z.enum(["high", "medium", "low"]).optional(),
  onViolation: z.enum(["block", "rewrite", "warn"]).optional(),
  reason: z.string().max(200).default(""),
  by: z.enum(["project", "volume-policy", "user"]).default("user"),
});

export type ConstraintOverride = z.infer<typeof ConstraintOverrideSchema>;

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
    /** 可选：项目级对外部结构卡规则的覆盖或关闭（不修改原卡文件） */
    overrides: z.array(ConstraintOverrideSchema).default([]),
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
