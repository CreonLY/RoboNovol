import type { ModelConfig } from "../config";
import { callChat, type ChatMessage } from "../llm/gateway";
import { loadConstitution, loadExpandSkill } from "./prompts";
import type { ChapterOutline } from "./schemas";

/**
 * 定向扩写（硬下限的执行手段）。
 *
 * 为什么不是"再重写一遍"：
 *   重写会把已经写对的部分一起换掉，而且大概率又短。
 *   扩写保留原文，只加深细节——它能命中"密度不足"这个病因。
 *
 * 为什么不一次补足：
 *   缺口越大，注水风险越高。这里只做一次、且给出明确目标区间；
 *   仍然不够就接受并告警，不进入循环。
 */

export function beatBudgets(outline: ChapterOutline): number[] {
  const n = Math.max(1, outline.beats.length);
  const per = Math.round(outline.targetWords / n);
  return outline.beats.map(() => Math.min(800, Math.max(300, per)));
}

export function buildExpandMessages(args: {
  text: string;
  outline: ChapterOutline;
  currentWords: number;
  minWords: number;
  maxWords: number;
}): ChatMessage[] {
  const gap = Math.max(0, args.minWords - args.currentWords);
  const budgets = beatBudgets(args.outline);

  return [
    {
      role: "system",
      content: `${loadConstitution()}\n\n---\n\n${loadExpandSkill()}`,
    },
    {
      role: "user",
      content: [
        "## 本章章纲（情节不可更改）",
        `- 核心事件：${args.outline.coreEvent}`,
        ...args.outline.beats.map((b, i) => `- beat${i + 1}（约 ${budgets[i]} 字）：${b}`),
        `- 章末钩子（必须原样保留）：${args.outline.hook}`,
        "",
        "## 字数目标",
        `- 当前：${args.currentWords} 字`,
        `- 硬下限：${args.minWords} 字，需要至少补 ${gap} 字`,
        `- 目标区间：${args.minWords}~${args.maxWords} 字`,
        "",
        "## 原文",
        args.text,
        "",
        "## 要求",
        "保留情节、人物、对话与章末钩子，只加深已有场景的细节，把字数写进目标区间。",
        "输出完整正文，不要片段，不要说明。",
      ].join("\n"),
    },
  ];
}

export async function expandChapter(args: {
  cfg: ModelConfig;
  messages: ChatMessage[];
  runId: string;
  stepId: string;
  signal?: AbortSignal;
}): Promise<string> {
  // 扩写需要一点发散性，温度略高于正文生成
  const res = await callChat(args.cfg, args.messages, {
    runId: args.runId,
    stepId: args.stepId,
    temperature: 0.9,
    jsonMode: false,
    signal: args.signal,
  });
  return res.text.trim();
}
