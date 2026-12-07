import { z } from "zod";
import type { Constraint } from "../project/manifest";
import type { ChapterOutline } from "./schemas";

/**
 * 纯判定逻辑：不碰网络、不碰数据库，可以单独跑、单独测。
 *
 * 三条原则：
 *   1. 只说"是什么"，不说"怎么办"。判定可以模糊（LLM 擅长），动作必须确定（代码说了算）。
 *   2. 能代码判的不用 LLM。正则、字数、引用存在性，一律零成本先跑。
 *   3. unclear 不等于 pass。拿不准就交给人工，不要静默放过。
 */

export const VerdictSchema = z.object({
  constraintId: z.string(),
  status: z.enum(["pass", "fail", "unclear"]),
  evidence: z.string().default(""),
  why: z.string().default(""),
  span: z.string().default(""),
  source: z.enum(["code", "llm"]).default("code"),
});
export type Verdict = z.infer<typeof VerdictSchema>;

export type CritiqueContext = {
  text: string;
  wordCount: number;
  characterNames: string[];
  threadTitles: string[];
  outline: ChapterOutline;
};

/** 零成本判定：正则 / 字数 / 引用存在性。跑在调用 LLM 之前。 */
export function deterministicVerdicts(
  ctx: CritiqueContext,
  constraints: Constraint[],
): Verdict[] {
  const out: Verdict[] = [];

  for (const c of constraints) {
    const e = c.enforcement;

    if (e.type === "forbidden_pattern") {
      const hits: string[] = [];
      for (const p of e.patterns) {
        try {
          const m = ctx.text.match(new RegExp(p, e.flags));
          if (m) hits.push(m[0]);
        } catch {
          // 坏正则不该拖垮整条流水线
        }
      }
      out.push({
        constraintId: c.id,
        status: hits.length ? "fail" : "pass",
        evidence: hits.join("、"),
        why: hits.length ? `命中禁用表达：${hits.join("、")}` : "未命中禁用表达",
        span: "",
        source: "code",
      });
      continue;
    }

    if (e.type === "numeric_range" && e.field === "wordCount") {
      const ok = ctx.wordCount >= e.min && ctx.wordCount <= e.max;
      out.push({
        constraintId: c.id,
        status: ok ? "pass" : "fail",
        evidence: `${ctx.wordCount} 字`,
        why: ok ? "字数在区间内" : `字数超出 ${e.min}~${e.max} 区间`,
        span: "",
        source: "code",
      });
      continue;
    }

    if (e.type === "numeric_range" && e.field === "beats") {
      const n = ctx.outline.beats.length;
      const ok = n >= e.min && n <= e.max;
      out.push({
        constraintId: c.id,
        status: ok ? "pass" : "fail",
        evidence: `${n} 拍`,
        why: ok ? "beats 数量在区间内" : `beats 数量超出 ${e.min}~${e.max}`,
        span: "",
        source: "code",
      });
      continue;
    }

    if (e.type === "reference") {
      const pool = e.collection === "characters" ? ctx.characterNames : ctx.threadTitles;
      const refs =
        e.collection === "characters" ? ctx.outline.characters : ctx.outline.threadsToPayoff;
      const missing = refs.filter((r) => !pool.includes(r));
      out.push({
        constraintId: c.id,
        status: missing.length ? "fail" : "pass",
        evidence: missing.join("、"),
        why: missing.length ? `引用了不存在的条目：${missing.join("、")}` : "引用均存在",
        span: "",
        source: "code",
      });
    }
  }

  return out;
}

/** 需要 LLM 判断的约束：只把 rubric 给裁判，绝不给生成者。 */
export function llmJudgedConstraints(
  constraints: Constraint[],
  characterNames: string[],
): Constraint[] {
  return constraints.filter(
    (c) =>
      c.enforcement.type === "llm_rubric" &&
      (c.scope !== "character" || characterNames.includes(c.subject ?? "")),
  );
}

/**
 * 同一条约束只保留最严重的判定（fail > unclear > pass）。
 *
 * 真实踩过：模型对同一条约束返回了 fail 和 pass 各一条，导致决策在 rewrite/block 之间反复。
 * 抽成纯函数是为了能被 eval 直接测——判定逻辑不该只能靠调模型来验证。
 */
export function canonicalizeVerdicts(raw: Verdict[]): Verdict[] {
  const rank: Record<string, number> = { pass: 0, unclear: 1, fail: 2 };
  const map = new Map<string, Verdict>();
  for (const v of raw) {
    const prev = map.get(v.constraintId);
    if (!prev || (rank[v.status] ?? 0) > (rank[prev.status] ?? 0)) {
      map.set(v.constraintId, v);
    }
  }
  return [...map.values()];
}

export type Decision = {
  action: "accept" | "rewrite" | "block";
  reasons: string[];
};

/**
 * 决策权在代码：判定给 LLM，动作由这里定。
 * 优先级 block > rewrite > accept。unclear 只记录，不阻断。
 */
export function decideAction(verdicts: Verdict[], constraints: Constraint[]): Decision {
  const byId = new Map(constraints.map((c) => [c.id, c]));
  const reasons: string[] = [];
  let action: Decision["action"] = "accept";

  for (const v of verdicts) {
    if (v.status === "pass") continue;
    const c = byId.get(v.constraintId);
    if (!c) continue;

    if (v.status === "unclear") {
      reasons.push(`「${c.name}」判定不明：${v.why || "正文信息不足"}`);
      continue;
    }

    if (c.onViolation === "block") {
      action = "block";
      reasons.push(`「${c.name}」阻断：${v.why}`);
    } else if (c.onViolation === "rewrite" && action !== "block") {
      action = "rewrite";
      reasons.push(`「${c.name}」需重写：${v.why}`);
    } else {
      reasons.push(`「${c.name}」告警：${v.why}`);
    }
  }

  return { action, reasons };
}
