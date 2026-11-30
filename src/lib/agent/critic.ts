import { z } from "zod";
import type { ModelConfig } from "../config";
import { callChat, callStructured, type ChatMessage } from "../llm/gateway";
import type { Constraint } from "../project/manifest";
import type { ChapterOutline, Obligation } from "./schemas";
import {
  llmJudgedConstraints,
  type CritiqueContext,
  type Verdict,
} from "./critic-core";

export { decideAction, deterministicVerdicts, llmJudgedConstraints } from "./critic-core";
export type { CritiqueContext, Decision, Verdict } from "./critic-core";

/**
 * Critic 的 I/O 部分：与模型交互、组装修订提示词。
 * 纯判定逻辑在 critic-core.ts，那边不碰网络，可单独测试。
 */

const LlmCritiqueSchema = z.object({
  verdicts: z.array(
    z.object({
      constraintId: z.string().min(1),
      status: z.enum(["pass", "fail", "unclear"]),
      evidence: z.string().default(""),
      why: z.string().default(""),
      span: z.string().default(""),
    }),
  ),
});

export async function critiqueWithLLM(args: {
  cfg: ModelConfig;
  ctx: CritiqueContext;
  constraints: Constraint[];
  obligations: Obligation[];
  runId: string;
  stepId: string;
  /** 只判这些约束（复验时用来省钱：没被判 fail 的不用再看一遍） */
  onlyIds?: string[];
  signal?: AbortSignal;
}): Promise<Verdict[]> {
  const judged = llmJudgedConstraints(args.constraints, args.ctx.characterNames).filter(
    (c) => !args.onlyIds || args.onlyIds.includes(c.id),
  );
  if (judged.length === 0) return [];

  const obligationText = args.obligations.length
    ? args.obligations
        .map(
          (o) =>
            `- ${o.constraintId}（${o.mode}）：${o.plan}｜证据：${o.evidence}` +
            (o.escalation ? `｜升级：${o.escalation}` : ""),
        )
        .join("\n")
    : "（本章声明无约束义务，属于过渡章）";

  const rubricText = judged
    .map(
      (c) =>
        `### ${c.id}｜${c.name}（severity=${c.severity}）\n` +
        `- 规则：${c.statement}\n` +
        (c.cost ? `- 违约代价：${c.cost.violation}\n` : "") +
        `- 判定标准：${c.enforcement.type === "llm_rubric" ? c.enforcement.rubric : ""}`,
    )
    .join("\n\n");

  const messages: ChatMessage[] = [
    {
      role: "system",
      content:
        "你是网文审稿人。你只做判定，不改稿、不夸奖、不解释写作技巧。\n" +
        "对每一条约束给出 pass / fail / unclear 三态之一。\n" +
        "- pass：正文确实满足\n" +
        "- fail：明确违反或未兑现\n" +
        "- unclear：正文信息不足，无法判断（不要因为拿不准就给 pass）\n" +
        "**每条约束只能输出一条 verdict。** 如果同一约束在正文不同位置表现不一致，" +
        "取最严重的那一条，并在 why 里说明是哪一处。\n" +
        "evidence 必须引用正文原句或明确指出「未出现」。span 写大致位置（如「第 3~5 段」）。\n" +
        "只输出 JSON，不要 markdown。",
    },
    {
      role: "user",
      content: [
        "## 约束清单（每一条都要判）",
        rubricText,
        "",
        "## 本章声明的义务",
        obligationText,
        "",
        "## 正文",
        args.ctx.text,
        "",
        "## 输出格式",
        '{"verdicts":[{"constraintId":"...","status":"pass|fail|unclear","evidence":"...","why":"...","span":"..."}]}',
      ].join("\n"),
    },
  ];

  const res = await callStructured({
    cfg: args.cfg,
    messages,
    schema: LlmCritiqueSchema,
    runId: args.runId,
    stepId: args.stepId,
    jsonMode: args.cfg.jsonMode,
    maxRepair: 2,
    signal: args.signal,
  });

  // 去重：同一条约束只保留最严重的判定（fail > unclear > pass）。
  // 真实踩过：模型对同一条约束返回了 fail 和 pass 各一条，导致决策在 rewrite/block 之间反复。
  const rank: Record<string, number> = { pass: 0, unclear: 1, fail: 2 };
  const canonical = new Map<string, Verdict>();
  for (const v of res.data.verdicts) {
    const mapped: Verdict = { ...v, source: "llm" as const };
    const prev = canonical.get(v.constraintId);
    if (!prev || rank[v.status] > rank[prev.status]) {
      canonical.set(v.constraintId, mapped);
    }
  }

  return [...canonical.values()];
}

/** 定向重写的提示词：只修被判 fail 的部分，别把写对的一起改坏。 */
export function buildRevisionMessages(args: {
  text: string;
  verdicts: Verdict[];
  constraints: Constraint[];
  outline: ChapterOutline;
}): ChatMessage[] {
  const byId = new Map(args.constraints.map((c) => [c.id, c]));
  const problems = args.verdicts
    .filter((v) => v.status === "fail")
    .map((v) => {
      const c = byId.get(v.constraintId);
      return (
        `- 「${c?.name ?? v.constraintId}」：${v.why}${v.span ? `（位置：${v.span}）` : ""}` +
        (c?.cost ? `\n  违约代价必须是：${c.cost.violation}` : "")
      );
    })
    .join("\n");

  return [
    {
      role: "system",
      content:
        "你是修订者。只修被指出的问题，保留其余文字。\n" +
        "输出完整正文（不要只给片段），不加标题、不加说明。",
    },
    {
      role: "user",
      content: [
        "## 必须修正的问题",
        problems,
        "",
        "## 本章义务（不可更改）",
        args.outline.obligations
          .map((o) => `- ${o.constraintId}（${o.mode}）：${o.plan}｜证据：${o.evidence}`)
          .join("\n") || "（无）",
        "",
        "## 原文",
        args.text,
        "",
        "## 要求",
        "只针对上面的问题做修改，其余段落保持原样。",
        `目标字数约 ${args.outline.targetWords} 字。章末必须落在：${args.outline.hook}`,
      ].join("\n"),
    },
  ];
}

export async function reviseText(args: {
  cfg: ModelConfig;
  messages: ChatMessage[];
  runId: string;
  stepId: string;
  signal?: AbortSignal;
}): Promise<string> {
  const res = await callChat(args.cfg, args.messages, {
    runId: args.runId,
    stepId: args.stepId,
    temperature: 0.8,
    jsonMode: false,
    signal: args.signal,
  });
  return res.text.trim();
}
