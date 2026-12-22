import { z } from "zod";
import type { ModelConfig } from "../config";
import { callChat, callStructured, type ChatMessage } from "../llm/gateway";
import type { Constraint } from "../project/manifest";
import type { ChapterOutline, Obligation } from "./schemas";
import {
  buildInfoBoundaryVerdicts,
  canonicalizeVerdicts,
  planCriticPanels,
  summarizeBeatCoverageVerdict,
  type CharacterBoundary,
  type CritiqueContext,
  type Verdict,
} from "./critic-core";

export {
  decideAction,
  deterministicVerdicts,
  llmJudgedConstraints,
  planCriticPanels,
} from "./critic-core";
export type {
  CharacterBoundary,
  CriticPanel,
  CritiqueContext,
  Decision,
  Verdict,
} from "./critic-core";

/**
 * Critic 的 I/O 部分（P1-2 专职并行审阅席）：
 *
 * 把单体 Critic 拆成 3 个上下文隔离的专职审阅席，用 Promise.all 并行执行：
 *   1. rules         ：只看 world/chapter/text 规则与代价梯度（高精度查破戒与升级维度）
 *   2. info-boundary ：只看 character 规则 + 出场角色 knows/doesntKnow 禁区（防角色降智/穿帮）
 *   3. beats         ：只看章纲 beats + hook 覆盖度（防漏拍、防忘了钩子）
 *
 * 复验（onlyIds）时只重跑命中的席位，未失败的席位零调用。
 */

const LlmVerdictItemSchema = z.object({
  constraintId: z.string().min(1),
  status: z.enum(["pass", "fail", "unclear"]),
  evidence: z.string().default(""),
  why: z.string().default(""),
  span: z.string().default(""),
});

const RulesPanelSchema = z.object({
  verdicts: z.array(LlmVerdictItemSchema).default([]),
});

const InfoBoundaryPanelSchema = z.object({
  verdicts: z.array(LlmVerdictItemSchema).default([]),
  violations: z
    .array(
      z.object({
        character: z.string().min(1),
        quote: z.string().default(""),
        usedInfo: z.string().min(1),
        why: z.string().default(""),
      }),
    )
    .default([]),
});

const BeatsPanelSchema = z.object({
  beatCoverage: z
    .array(
      z.object({
        beat: z.number().int().min(1),
        covered: z.boolean(),
        span: z.string().default(""),
        note: z.string().default(""),
      }),
    )
    .default([]),
  hookCovered: z.boolean().default(true),
  hookNote: z.string().default(""),
});

async function runRulesPanel(args: {
  cfg: ModelConfig;
  text: string;
  constraints: Constraint[];
  obligations: Obligation[];
  runId: string;
  stepId: string;
  signal?: AbortSignal;
}): Promise<Verdict[]> {
  const obligationText = args.obligations.length
    ? args.obligations
        .map(
          (o) =>
            `- ${o.constraintId}（${o.mode}）：${o.plan}｜证据：${o.evidence}` +
            (o.escalation ? `｜升级：${o.escalation}` : ""),
        )
        .join("\n")
    : "（本章声明无约束义务，属于过渡章）";

  const rubricText = args.constraints
    .map(
      (c) =>
        `### ${c.id}｜${c.name}（severity=${c.severity}）\n` +
        `- 规则：${c.statement}\n` +
        (c.cost?.baseline ? `- 守规代价（基准）：${c.cost.baseline}\n` : "") +
        (c.cost ? `- 违约代价（叠加）：${c.cost.violation}\n` : "") +
        (c.cost ? `- 升级判据：${c.cost.escalation}\n` : "") +
        `- 判定标准：${c.enforcement.type === "llm_rubric" ? c.enforcement.rubric : ""}`,
    )
    .join("\n\n");

  const messages: ChatMessage[] = [
    {
      role: "system",
      content:
        "你是网文「法条与代价」专职审稿人。你只判定世界规则、结构约束与代价兑现，不改稿、不夸奖、不评价文笔。\n" +
        "对每条约束给出 pass / fail / unclear 三态之一：\n" +
        "- pass：正文确实满足（破戒时必须同时写出守规基准与明显更重的违约升级维度，且未挪用其他规则惩罚）\n" +
        "- fail：明确违反、代价未兑现、仅复述基准代价冒充升级、或跨规则挪用惩罚\n" +
        "- unclear：正文信息不足，无法判断（拿不准就给 unclear，不要给 pass）\n" +
        "**每条约束只能输出一条 verdict。** evidence 必须引用正文原句或写「未出现」。只输出严格 JSON。",
    },
    {
      role: "user",
      content: [
        "## 法条与约束清单（每条都要判）",
        rubricText,
        "",
        "## 本章声明的义务",
        obligationText,
        "",
        "## 正文",
        args.text,
        "",
        "## 输出格式",
        '{"verdicts":[{"constraintId":"...","status":"pass|fail|unclear","evidence":"...","why":"...","span":"..."}]}',
      ].join("\n"),
    },
  ];

  const res = await callStructured({
    cfg: args.cfg,
    messages,
    schema: RulesPanelSchema,
    runId: args.runId,
    stepId: args.stepId,
    jsonMode: args.cfg.jsonMode,
    maxRepair: 2,
    temperature: 0.2,
    signal: args.signal,
  });

  return canonicalizeVerdicts(
    res.data.verdicts.map((v) => ({
      ...v,
      source: "llm" as const,
      panel: "rules" as const,
    })),
  );
}

async function runInfoBoundaryPanel(args: {
  cfg: ModelConfig;
  text: string;
  characterConstraints: Constraint[];
  boundaries: CharacterBoundary[];
  runId: string;
  stepId: string;
  signal?: AbortSignal;
}): Promise<Verdict[]> {
  const boundaryText = args.boundaries.length
    ? args.boundaries
        .map((b) =>
          [
            `### ${b.name}`,
            b.knows.length ? `- 已知：${b.knows.join("；")}` : "- 已知：（无记录）",
            b.doesntKnow.length
              ? `- 不知道（禁区，严禁据此下结论或行动）：${b.doesntKnow.join("；")}`
              : "- 不知道：（无明确禁区）",
          ].join("\n"),
        )
        .join("\n\n")
    : "（无额外人物边界档案）";

  const constraintText = args.characterConstraints.length
    ? args.characterConstraints
        .map(
          (c) =>
            `### ${c.id}｜${c.name}（subject=${c.subject ?? ""}）\n` +
            `- 规则：${c.statement}\n` +
            `- 判定标准：${c.enforcement.type === "llm_rubric" ? c.enforcement.rubric : ""}`,
        )
        .join("\n\n")
    : "（无显式人物级约束，仅检查上方人物的「不知道」清单）";

  const messages: ChatMessage[] = [
    {
      role: "system",
      content:
        "你是网文「角色信息边界」专职审稿人。你只检查一件事：角色有没有用到他不该知道的信息。\n" +
        "判定纪律：\n" +
        "- 角色只是「怀疑」「不安」「直觉不对」→ 不算越界；\n" +
        "- 角色明确说出结论、据此采取针对性行动、或直接引用他「不知道」清单里的事实 → 算越界。\n" +
        "- 若给出了人物级约束（verdicts），必须逐条输出 pass / fail / unclear；\n" +
        "- 若发现任何角色越界使用了「不知道」清单里的内容，写入 violations 并引用正文原句；没有则留空数组。\n" +
        "只输出严格 JSON，不要 markdown。",
    },
    {
      role: "user",
      content: [
        "## 本章人物已知/不知道边界",
        boundaryText,
        "",
        "## 人物级显式约束（若有则逐条判）",
        constraintText,
        "",
        "## 正文",
        args.text,
        "",
        "## 输出格式",
        '{"verdicts":[{"constraintId":"...","status":"pass|fail|unclear","evidence":"...","why":"...","span":"..."}],"violations":[{"character":"人物名","quote":"正文原句","usedInfo":"越界使用的未知信息","why":"判定理由"}]}',
      ].join("\n"),
    },
  ];

  const res = await callStructured({
    cfg: args.cfg,
    messages,
    schema: InfoBoundaryPanelSchema,
    runId: args.runId,
    stepId: args.stepId,
    jsonMode: args.cfg.jsonMode,
    maxRepair: 2,
    temperature: 0.2,
    signal: args.signal,
  });

  return buildInfoBoundaryVerdicts({
    rawVerdicts: res.data.verdicts,
    dynamicViolations: res.data.violations,
    activeCharacters: args.boundaries.map((b) => b.name),
  });
}

async function runBeatsPanel(args: {
  cfg: ModelConfig;
  text: string;
  outline: ChapterOutline;
  runId: string;
  stepId: string;
  signal?: AbortSignal;
}): Promise<Verdict[]> {
  const beatsList = args.outline.beats.map((b, i) => `${i + 1}. ${b}`).join("\n");

  const messages: ChatMessage[] = [
    {
      role: "system",
      content:
        "你是网文「拍点核对员」。你只核对章纲的每一拍（beat）和章末钩子是否真的落进了正文，不评价文笔、不检查世界观。\n" +
        "- covered=true：正文确实写出了该拍的核心动作与结果（不能一句带过跳过）\n" +
        "- covered=false：正文漏写了该拍，或把该拍压缩成无关过场\n" +
        "只输出严格 JSON，不要 markdown。",
    },
    {
      role: "user",
      content: [
        `## 核心事件：${args.outline.coreEvent}`,
        "## 本章拍点清单（逐拍核对）",
        beatsList,
        `## 章末钩子：${args.outline.hook}`,
        "",
        "## 正文",
        args.text,
        "",
        "## 输出格式",
        '{"beatCoverage":[{"beat":1,"covered":true,"span":"第1~2段","note":""}],"hookCovered":true,"hookNote":""}',
      ].join("\n"),
    },
  ];

  const res = await callStructured({
    cfg: args.cfg,
    messages,
    schema: BeatsPanelSchema,
    runId: args.runId,
    stepId: args.stepId,
    jsonMode: args.cfg.jsonMode,
    maxRepair: 2,
    temperature: 0.2,
    signal: args.signal,
  });

  return [
    summarizeBeatCoverageVerdict({
      beatCoverage: res.data.beatCoverage,
      totalBeats: args.outline.beats.length,
      hookCovered: res.data.hookCovered,
      hookNote: res.data.hookNote,
    }),
  ];
}

export async function critiqueWithLLM(args: {
  cfg: ModelConfig;
  ctx: CritiqueContext;
  constraints: Constraint[];
  obligations: Obligation[];
  runId: string;
  stepId: string;
  /** 只判这些约束（复验时精确路由到对应专职席位，未失败的席位不重跑） */
  onlyIds?: string[];
  signal?: AbortSignal;
}): Promise<Verdict[]> {
  const plan = planCriticPanels({
    constraints: args.constraints,
    characterNames: args.ctx.characterNames,
    characterBoundaries: args.ctx.characterBoundaries,
    outline: args.ctx.outline,
    onlyIds: args.onlyIds,
  });

  const tasks: Promise<Verdict[]>[] = [];

  if (plan.runRules) {
    tasks.push(
      runRulesPanel({
        cfg: args.cfg,
        text: args.ctx.text,
        constraints: plan.rulesConstraints,
        obligations: args.obligations,
        runId: args.runId,
        stepId: args.stepId,
        signal: args.signal,
      }),
    );
  }

  if (plan.runInfoBoundary) {
    tasks.push(
      runInfoBoundaryPanel({
        cfg: args.cfg,
        text: args.ctx.text,
        characterConstraints: plan.characterConstraints,
        boundaries: plan.activeBoundaries,
        runId: args.runId,
        stepId: args.stepId,
        signal: args.signal,
      }),
    );
  }

  if (plan.runBeats) {
    tasks.push(
      runBeatsPanel({
        cfg: args.cfg,
        text: args.ctx.text,
        outline: args.ctx.outline,
        runId: args.runId,
        stepId: args.stepId,
        signal: args.signal,
      }),
    );
  }

  if (tasks.length === 0) return [];

  const nested = await Promise.all(tasks);
  return canonicalizeVerdicts(nested.flat());
}

/** 定向重写的提示词：只修被判 fail 的部分（含硬约束、漏拍、信息边界越界），别把写对的一起改坏。 */
export function buildRevisionMessages(args: {
  text: string;
  verdicts: Verdict[];
  constraints: Constraint[];
  outline: ChapterOutline;
}): ChatMessage[] {
  const byId = new Map(args.constraints.map((c) => [c.id, c]));
  const problems = args.verdicts
    .filter(
      (v) =>
        v.status === "fail" &&
        v.constraintId !== "style-dna" &&
        v.constraintId !== "style-banned",
    )
    .map((v) => {
      const c = byId.get(v.constraintId);
      const label =
        c?.name ??
        (v.constraintId === "outline-beats"
          ? "章纲拍点覆盖"
          : v.constraintId.startsWith("info-boundary:")
            ? `信息边界（${v.constraintId.slice("info-boundary:".length)}）`
            : v.constraintId);
      return (
        `- 「${label}」：${v.why}${v.span ? `（位置：${v.span}）` : ""}` +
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
        problems || "（按章纲补齐缺失细节）",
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
