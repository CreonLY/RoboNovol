import { z } from "zod";
import type { ModelConfig } from "../config";
import { resolveRoleConfig } from "../config";
import { callStructured, type ChatMessage, type Usage } from "../llm/gateway";
import type { SlopRulePack } from "./schema";
import {
  detectSlop,
  joinParagraphs,
  scoreSingleParagraphSlop,
  splitParagraphs,
  type SlopReport,
} from "./detector";

/**
 * 局部手术级去 AI 味润色器（Surgical Polish）。
 *
 * 与整章重写的本质区别：
 *   1. 只切出被确定性扫描器标红的 2~6 个脏段落 + 前后各 1 段只读上下文；
 *   2. 路由至独立的 `polish` 席位（支持配异构模型家族，物理切掉同源 AI 腔）；
 *   3. 每段补丁独立过确定性守卫（人名守恒 + 字数漂移 ±40% + Slop 评分严格下降），
 *      单段不过只回滚该段，绝不破坏整章事实与代价。
 */

const PolishResponseSchema = z.object({
  replacements: z
    .array(
      z.object({
        paragraphIndex: z.number().int().min(0),
        text: z.string().min(4),
      }),
    )
    .default([]),
});

export type RolledBackPatch = {
  paragraphIndex: number;
  reason: string;
};

export type GuardedPatchResult = {
  text: string;
  replaced: number;
  rolledBack: RolledBackPatch[];
};

/**
 * 确定性局部补丁守卫（纯函数，可直接单测）。
 */
export function applyGuardedParagraphPatches(args: {
  originalText: string;
  replacements: Array<{ paragraphIndex: number; text: string }>;
  targetIndices: Set<number>;
  characterNames: string[];
  scoreParagraph: (para: string) => number;
}): GuardedPatchResult {
  const paragraphs = splitParagraphs(args.originalText);
  const rolledBack: RolledBackPatch[] = [];
  let replaced = 0;

  const seen = new Set<number>();
  for (const item of args.replacements) {
    const idx = item.paragraphIndex;
    if (seen.has(idx)) continue;
    seen.add(idx);

    if (!args.targetIndices.has(idx) || idx < 0 || idx >= paragraphs.length) {
      rolledBack.push({ paragraphIndex: idx, reason: "越界或非目标段落，已拒绝修改" });
      continue;
    }

    const orig = paragraphs[idx];
    const next = item.text.replace(/\r\n/g, "\n").replace(/\n+/g, " ").trim();
    if (!next) {
      rolledBack.push({ paragraphIndex: idx, reason: "改写结果为空" });
      continue;
    }

    // 守卫 1：人名守恒（原段出现过的已建档角色名不可丢失）
    const missingChars = args.characterNames.filter(
      (name) => name && orig.includes(name) && !next.includes(name),
    );
    if (missingChars.length > 0) {
      rolledBack.push({
        paragraphIndex: idx,
        reason: `丢失原段角色名：${missingChars.join("、")}`,
      });
      continue;
    }

    // 守卫 2：字数漂移守卫（防止把情节删空或疯狂注水）
    const origLen = orig.replace(/\s/g, "").length;
    const nextLen = next.replace(/\s/g, "").length;
    const minLen = Math.max(8, Math.floor(origLen * 0.55));
    const maxLen = Math.ceil(origLen * 1.45) + 16;
    if (nextLen < minLen || nextLen > maxLen) {
      rolledBack.push({
        paragraphIndex: idx,
        reason: `字数变动过大（${origLen} → ${nextLen}）`,
      });
      continue;
    }

    // 守卫 3：去味净收益守卫（必须严格降低局部 Slop 分，或消除 L3 复读且不引入新 Slop）
    const beforeLocal = args.scoreParagraph(orig);
    const afterLocal = args.scoreParagraph(next);
    if (beforeLocal > 0 && afterLocal >= beforeLocal) {
      rolledBack.push({
        paragraphIndex: idx,
        reason: `未降低 AI 味评分（${beforeLocal} → ${afterLocal}）`,
      });
      continue;
    }
    if (beforeLocal === 0 && afterLocal > 0) {
      rolledBack.push({
        paragraphIndex: idx,
        reason: `改写引入了新的 AI 套语（0 → ${afterLocal}）`,
      });
      continue;
    }

    paragraphs[idx] = next;
    replaced += 1;
  }

  return {
    text: joinParagraphs(paragraphs),
    replaced,
    rolledBack,
  };
}

export type SurgicalPolishResult = {
  text: string;
  replaced: number;
  rolledBack: RolledBackPatch[];
  beforeScore: number;
  afterScore: number;
  model: string;
  usage: Usage;
};

export async function surgicalPolishText(args: {
  cfg: ModelConfig;
  text: string;
  report: SlopReport;
  characterNames: string[];
  packs: SlopRulePack[];
  extraBanned?: string[];
  whitelist?: string[];
  recentChapterTexts?: string[];
  protectedTerms?: string[];
  maxParagraphs?: number;
  runId?: string | null;
  stepId?: string | null;
  signal?: AbortSignal;
}): Promise<SurgicalPolishResult> {
  const paragraphs = splitParagraphs(args.text);
  const limit = Math.min(8, Math.max(1, args.maxParagraphs ?? 6));
  const targets = args.report.dirtyParagraphs.slice(0, limit);

  if (targets.length === 0) {
    return {
      text: args.text,
      replaced: 0,
      rolledBack: [],
      beforeScore: args.report.score,
      afterScore: args.report.score,
      model: resolveRoleConfig(args.cfg, "polish").model,
      usage: { promptTokens: 0, completionTokens: 0 },
    };
  }

  const polishCfg = resolveRoleConfig(args.cfg, "polish");
  const blocks = targets.map((t) => {
    const prev = t.paragraphIndex > 0 ? paragraphs[t.paragraphIndex - 1] : "（章首）";
    const curr = paragraphs[t.paragraphIndex];
    const next =
      t.paragraphIndex + 1 < paragraphs.length ? paragraphs[t.paragraphIndex + 1] : "（章末）";
    const issues = t.findings
      .map((f) => `- [${f.layer}] ${f.label}（命中：「${f.matchedText}」，${f.note}）`)
      .join("\n");

    return [
      `### 待改段落 #${t.paragraphIndex}`,
      `上一段（只读衔接）：${prev.slice(-120)}`,
      `当前段落（需局部去味）：${curr}`,
      `下一段（只读衔接）：${next.slice(0, 120)}`,
      "命中问题：",
      issues,
    ].join("\n");
  });

  const messages: ChatMessage[] = [
    {
      role: "system",
      content:
        "你是中文小说文字编辑，负责做「段落级局部去 AI 味润色」。\n" +
        "绝对红线：\n" +
        "1. 只改写指出的段落，用具体动作、细节、自然口语替换掉命中的套语、高频对称句式或陈旧比喻；\n" +
        "2. 严禁增删剧情事件、严禁改动人物决定、严禁删掉任何已出场人名、严禁削弱代价描写或章末钩子；\n" +
        "3. 每段改写后的字数尽量与原段接近（±20% 内），不要合并或拆分段落；\n" +
        "4. 只输出严格 JSON，不要 markdown 代码块。",
    },
    {
      role: "user",
      content: [
        "## 需要局部去味的段落清单",
        blocks.join("\n\n"),
        "",
        "## 输出格式",
        '{"replacements":[{"paragraphIndex":0,"text":"改写后的完整单段正文"}]}',
      ].join("\n"),
    },
  ];

  const res = await callStructured({
    cfg: polishCfg,
    messages,
    schema: PolishResponseSchema,
    runId: args.runId,
    stepId: args.stepId,
    temperature: 0.6,
    signal: args.signal,
  });

  const targetIndices = new Set(targets.map((t) => t.paragraphIndex));
  const patched = applyGuardedParagraphPatches({
    originalText: args.text,
    replacements: res.data.replacements,
    targetIndices,
    characterNames: args.characterNames,
    scoreParagraph: (para) =>
      scoreSingleParagraphSlop({
        paragraph: para,
        packs: args.packs,
        extraBanned: args.extraBanned,
        whitelist: args.whitelist,
      }),
  });

  const afterReport = detectSlop({
    text: patched.text,
    packs: args.packs,
    extraBanned: args.extraBanned,
    whitelist: args.whitelist,
    recentChapterTexts: args.recentChapterTexts,
    protectedTerms: args.protectedTerms,
  });

  return {
    text: patched.text,
    replaced: patched.replaced,
    rolledBack: patched.rolledBack,
    beforeScore: args.report.score,
    afterScore: afterReport.score,
    model: polishCfg.model,
    usage: res.usage,
  };
}
