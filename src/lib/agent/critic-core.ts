import { z } from "zod";
import type { Constraint } from "../project/manifest";
import type { StyleDna } from "../cards/schema";
import { evaluateStyleDeviation } from "../cards/style-analyzer";
import type { SlopReport } from "../slop/detector";
import { normalizeTitle, type ChapterOutline } from "./schemas";

/**
 * 纯判定逻辑：不碰网络、不碰数据库，可以单独跑、单独测。
 *
 * 三条原则：
 *   1. 只说"是什么"，不说"怎么办"。判定可以模糊（LLM 擅长），动作必须确定（代码说了算）。
 *   2. 能代码判的不用 LLM。正则、字数、引用存在性，一律零成本先跑。
 *   3. unclear 不等于 pass。拿不准就交给人工，不要静默放过。
 */

export const CriticPanelSchema = z.enum(["code", "rules", "info-boundary", "beats"]);
export type CriticPanel = z.infer<typeof CriticPanelSchema>;

export const VerdictSchema = z.object({
  constraintId: z.string(),
  status: z.enum(["pass", "fail", "unclear"]),
  evidence: z.string().default(""),
  why: z.string().default(""),
  span: z.string().default(""),
  source: z.enum(["code", "llm"]).default("code"),
  panel: CriticPanelSchema.optional(),
});
export type Verdict = z.infer<typeof VerdictSchema>;

export type CharacterBoundary = {
  name: string;
  knows: string[];
  doesntKnow: string[];
};

export type CritiqueContext = {
  text: string;
  wordCount: number;
  characterNames: string[];
  threadTitles: string[];
  outline: ChapterOutline;
  /** 出场/相关人物的已知与不知道清单（供信息边界专职审阅席使用） */
  characterBoundaries?: CharacterBoundary[];
  /** 挂载风格卡时的客观 DNA 与禁用词（纯代码校验，只 warn 不阻断） */
  styleDna?: StyleDna | null;
  styleBanned?: string[];
  styleTolerance?: number;
  /** 三层 De-Slop 扫描报告（纯代码判定，由局部手术 polish 席位消化，不触发整章重写） */
  slopReport?: SlopReport | null;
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
        panel: "code",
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
        panel: "code",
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
        panel: "code",
      });
      continue;
    }

    if (e.type === "reference") {
      if (e.collection === "threads") {
        // 与 schemas.ts 保持同一归一化口径，避免章纲带「」放行后在验收阶段误 block
        const normPool = new Set(ctx.threadTitles.map(normalizeTitle));
        const missing = ctx.outline.threadsToPayoff.filter((r) => !normPool.has(normalizeTitle(r)));
        out.push({
          constraintId: c.id,
          status: missing.length ? "fail" : "pass",
          evidence: missing.join("、"),
          why: missing.length ? `引用了不存在的条目：${missing.join("、")}` : "引用均存在",
          span: "",
          source: "code",
          panel: "code",
        });
      } else {
        const missing = ctx.outline.characters.filter((r) => !ctx.characterNames.includes(r));
        out.push({
          constraintId: c.id,
          status: missing.length ? "fail" : "pass",
          evidence: missing.join("、"),
          why: missing.length ? `引用了不存在的条目：${missing.join("、")}` : "引用均存在",
          span: "",
          source: "code",
          panel: "code",
        });
      }
    }
  }

  // ── 风格卡纯代码 DNA 偏离检测（对应 design.md D4：只告警，不阻断） ────
  if (ctx.styleDna && ctx.text.trim().length > 0) {
    const evalRes = evaluateStyleDeviation(ctx.text, ctx.styleDna, ctx.styleTolerance ?? 0.15);
    const warned = evalRes.deviations.filter((d) => d.status === "warn");
    out.push({
      constraintId: "style-dna",
      status: warned.length ? "fail" : "pass",
      evidence: `DNA 吻合分 ${evalRes.score}/100`,
      why: warned.length
        ? warned.map((w) => w.message).join("；")
        : `风格指标全部落在容差区间内（${evalRes.score}/100）`,
      span: "",
      source: "code",
      panel: "code",
    });
  }

  if (ctx.styleBanned && ctx.styleBanned.length > 0 && ctx.text.trim().length > 0) {
    const hits = ctx.styleBanned.filter((w) => w && ctx.text.includes(w));
    out.push({
      constraintId: "style-banned",
      status: hits.length ? "fail" : "pass",
      evidence: hits.join("、"),
      why: hits.length ? `命中风格卡禁用词：${hits.join("、")}` : "未命中风格卡禁用词",
      span: "",
      source: "code",
      panel: "code",
    });
  }

  if (ctx.slopReport && ctx.text.trim().length > 0) {
    const dirty = ctx.slopReport.score >= 3;
    out.push({
      constraintId: "ai-slop",
      status: dirty ? "fail" : "pass",
      evidence: `Slop=${ctx.slopReport.score}（${ctx.slopReport.dirtyParagraphs.length}段）`,
      why: ctx.slopReport.summary,
      span: ctx.slopReport.dirtyParagraphs
        .slice(0, 4)
        .map((d) => `第${d.paragraphIndex + 1}段`)
        .join("、"),
      source: "code",
      panel: "code",
    });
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

export type CriticPanelPlan = {
  rulesConstraints: Constraint[];
  characterConstraints: Constraint[];
  activeBoundaries: CharacterBoundary[];
  runRules: boolean;
  runInfoBoundary: boolean;
  runBeats: boolean;
};

/**
 * 确定性审阅席路由（P1-2 核心）：按上下文关注面拆分，而不是让单个 Critic 一次判 8 条。
 *
 * - rules 席位        ：只看 world/chapter/text 的法条与代价梯度
 * - info-boundary 席位：只看 character 作用域约束 + 出场人物 knows/doesntKnow 边界
 * - beats 席位        ：只看章纲 beats + hook 覆盖度
 *
 * 复验（onlyIds 存在）时精确路由到命中的席位，未失败的席位完全不重跑、不烧 Token。
 */
export function planCriticPanels(args: {
  constraints: Constraint[];
  characterNames: string[];
  characterBoundaries?: CharacterBoundary[];
  outline: ChapterOutline;
  onlyIds?: string[];
}): CriticPanelPlan {
  const allLlm = llmJudgedConstraints(args.constraints, args.characterNames);
  const filtered = args.onlyIds
    ? allLlm.filter((c) => args.onlyIds!.includes(c.id))
    : allLlm;

  const rulesConstraints = filtered.filter((c) => c.scope !== "character");
  const characterConstraints = filtered.filter((c) => c.scope === "character");

  const castNames = new Set([
    ...(args.outline.characters ?? []),
    ...(args.outline.newCharacters ?? []).map((c) => c.name),
  ]);
  const beatsCount = (args.outline.beats ?? []).length;
  const allBoundaries = args.characterBoundaries ?? [];
  const castBoundaries = allBoundaries.filter(
    (b) =>
      (castNames.size === 0 || castNames.has(b.name)) &&
      (b.doesntKnow.length > 0 || b.knows.length > 0),
  );

  let activeBoundaries: CharacterBoundary[];
  if (args.onlyIds) {
    const targetedNames = new Set<string>([
      ...characterConstraints.map((c) => c.subject ?? "").filter(Boolean),
      ...args.onlyIds
        .filter((id) => id.startsWith("info-boundary:"))
        .map((id) => id.slice("info-boundary:".length)),
    ]);
    activeBoundaries = castBoundaries.filter((b) => targetedNames.has(b.name));
  } else {
    // 只有存在「不知道」禁区或关联人物约束时才送入信息边界席位，避免无禁区时白花调用
    const charConstraintSubjects = new Set(
      characterConstraints.map((c) => c.subject ?? "").filter(Boolean),
    );
    activeBoundaries = castBoundaries.filter(
      (b) => b.doesntKnow.length > 0 || charConstraintSubjects.has(b.name),
    );
  }

  const runRules = rulesConstraints.length > 0;
  const runInfoBoundary = characterConstraints.length > 0 || activeBoundaries.length > 0;
  const runBeats = args.onlyIds
    ? args.onlyIds.includes("outline-beats") && beatsCount > 0
    : beatsCount > 0;

  return {
    rulesConstraints,
    characterConstraints,
    activeBoundaries,
    runRules,
    runInfoBoundary,
    runBeats,
  };
}

export type BeatCoverageItem = {
  beat: number;
  covered: boolean;
  span?: string;
  note?: string;
};

/** 把拍点覆盖席位的结构化输出归约为统一 Verdict（纯函数，可单测）。 */
export function summarizeBeatCoverageVerdict(args: {
  beatCoverage: BeatCoverageItem[];
  totalBeats: number;
  hookCovered: boolean;
  hookNote?: string;
}): Verdict {
  if (args.totalBeats <= 0) {
    return {
      constraintId: "outline-beats",
      status: "pass",
      evidence: "无拍点",
      why: "章纲未定义 beats",
      span: "",
      source: "llm",
      panel: "beats",
    };
  }

  if (args.beatCoverage.length === 0) {
    return {
      constraintId: "outline-beats",
      status: "unclear",
      evidence: "",
      why: "拍点审阅未返回逐拍明细",
      span: "",
      source: "llm",
      panel: "beats",
    };
  }

  const byBeat = new Map(args.beatCoverage.map((b) => [b.beat, b]));
  const missed: number[] = [];
  const spans: string[] = [];
  for (let i = 1; i <= args.totalBeats; i++) {
    const item = byBeat.get(i);
    if (!item || !item.covered) {
      missed.push(i);
    } else if (item.span) {
      spans.push(`b${i}:${item.span}`);
    }
  }

  const issues: string[] = [];
  if (missed.length > 0) {
    issues.push(`漏拍：beat ${missed.join(" / ")}`);
  }
  if (!args.hookCovered) {
    issues.push(`章末钩子未落实${args.hookNote ? `（${args.hookNote}）` : ""}`);
  }

  const ok = issues.length === 0;
  return {
    constraintId: "outline-beats",
    status: ok ? "pass" : "fail",
    evidence: ok
      ? `全部 ${args.totalBeats} 拍与钩子均已覆盖`
      : issues.join("；"),
    why: ok
      ? `章纲 ${args.totalBeats} 拍及章末钩子全部落地`
      : issues.join("；"),
    span: spans.slice(0, 4).join("，"),
    source: "llm",
    panel: "beats",
  };
}

export type InfoBoundaryViolation = {
  character: string;
  quote: string;
  usedInfo: string;
  why: string;
};

/** 合并人物级规则判定与动态 doesnt_know 越界告警（纯函数，可单测）。 */
export function buildInfoBoundaryVerdicts(args: {
  rawVerdicts: Array<Omit<Verdict, "source" | "panel">>;
  dynamicViolations: InfoBoundaryViolation[];
  activeCharacters: string[];
}): Verdict[] {
  const out: Verdict[] = args.rawVerdicts.map((v) => ({
    ...v,
    source: "llm" as const,
    panel: "info-boundary" as const,
  }));

  const violatedChars = new Set<string>();
  for (const v of args.dynamicViolations) {
    const name = v.character.trim();
    if (!name) continue;
    violatedChars.add(name);
    out.push({
      constraintId: `info-boundary:${name}`,
      status: "fail",
      evidence: v.quote || "正文越界表述",
      why: `「${name}」疑似越界使用未知信息（${v.usedInfo}）：${v.why}`,
      span: "",
      source: "llm",
      panel: "info-boundary",
    });
  }

  // 若未触发任何动态越界，但检视了出场角色禁区，记录一条干净的 pass 汇总便于可观测
  if (violatedChars.size === 0 && args.activeCharacters.length > 0) {
    out.push({
      constraintId: "info-boundary:cast",
      status: "pass",
      evidence: `已核查：${args.activeCharacters.join("、")}`,
      why: "出场角色未越界使用「不知道」清单中的信息",
      span: "",
      source: "llm",
      panel: "info-boundary",
    });
  }

  return canonicalizeVerdicts(out);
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

    // 内置诊断类判定永远只做 warn 告警，绝不误触发自动重写或阻断：
    //   - style-dna / style-banned：风格偏离（防参数化八股文）
    //   - outline-beats：拍点覆盖提示（若触发其他重写，revise 会顺手一并补齐）
    //   - info-boundary:*：动态 doesnt_know 越界告警（显式写入 constraints.json 的规则仍按其 onViolation 执行）
    if (
      v.constraintId === "style-dna" ||
      v.constraintId === "style-banned" ||
      v.constraintId === "ai-slop" ||
      v.constraintId === "outline-beats" ||
      v.constraintId.startsWith("info-boundary:")
    ) {
      const label =
        v.constraintId === "style-dna"
          ? "风格卡 DNA"
          : v.constraintId === "style-banned"
            ? "风格卡禁用词"
            : v.constraintId === "ai-slop"
              ? "去 AI 味扫描"
              : v.constraintId === "outline-beats"
                ? "拍点覆盖"
                : "信息边界";
      if (v.status === "unclear") {
        reasons.push(`「${label}」判定不明：${v.why}`);
      } else {
        reasons.push(`「${label}」告警：${v.why}`);
      }
      continue;
    }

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
