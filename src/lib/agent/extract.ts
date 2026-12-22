import type { ModelConfig } from "../config";
import { callStructured, type ChatMessage } from "../llm/gateway";
import { loadConstitution, loadExtractSkill } from "./prompts";
import {
  ChapterExtractSchema,
  type ChapterExtract,
  type ChapterOutline,
} from "./schemas";
import type { StoryState } from "./assembler";

/**
 * 章末事实抽取（Observer 段）。
 *
 * 两段式里的第一段：**自由理解 + 强约束输出**。
 * 第二段是 state-apply.ts 里的确定性写入（Reflector）。
 *
 * 为什么不让模型直接改库：
 *   模型输出的是"候选事实"，代码才是唯一有写权限的一方。
 *   模型说"沈砚得到了钥匙"，代码要先确认钥匙这条线索存在、名字对得上，才落库。
 */

function parseList(raw: string): string[] {
  try {
    const v: unknown = JSON.parse(raw);
    return Array.isArray(v) ? v.map((x) => String(x)) : [];
  } catch {
    return [];
  }
}

function parseRecord(raw: string): Record<string, unknown> {
  try {
    const v: unknown = JSON.parse(raw);
    return v && typeof v === "object" && !Array.isArray(v) ? (v as Record<string, unknown>) : {};
  } catch {
    return {};
  }
}

function renderRoster(state: StoryState): string {
  if (state.characters.length === 0) return "（本书尚未建档任何角色）";
  return state.characters
    .map((c) => {
      const st = parseRecord(c.state);
      const stText = Object.entries(st)
        .map(([k, v]) => `${k}=${String(v)}`)
        .join("；");
      const knows = parseList(c.knows);
      return [
        `### ${c.name}（${c.role}）`,
        c.goal ? `- 目标：${c.goal}` : "",
        stText ? `- 当前状态：${stText}` : "",
        knows.length ? `- 已知：${knows.join("；")}` : "",
        c.last_seen_chapter ? `- 最近出场：第 ${c.last_seen_chapter} 章` : "",
      ]
        .filter(Boolean)
        .join("\n");
    })
    .join("\n\n");
}

function renderThreadList(state: StoryState): string {
  if (state.openThreads.length === 0) return "（暂无进行中的线索）";
  // 不加「」包裹标题，避免渲染格式诱导模型连引号一起抄回来
  return state.openThreads
    .map((t) => `- ${t.title}（${t.status}）${t.detail ? `：${t.detail}` : ""}`)
    .join("\n");
}

export async function extractChapterState(args: {
  cfg: ModelConfig;
  text: string;
  outline: ChapterOutline;
  state: StoryState;
  runId: string;
  stepId: string;
  signal?: AbortSignal;
}): Promise<ChapterExtract> {
  const messages: ChatMessage[] = [
    { role: "system", content: `${loadConstitution()}\n\n---\n\n${loadExtractSkill()}` },
    {
      role: "user",
      content: [
        "## 人物名册",
        renderRoster(args.state),
        "",
        "## 线索清单",
        renderThreadList(args.state),
        "",
        "## 本章章纲（仅供对照，不是事实来源）",
        `- 核心事件：${args.outline.coreEvent}`,
        ...args.outline.beats.map((b, i) => `- beat${i + 1}：${b}`),
        args.outline.obligations.length
          ? "- 本章义务：" +
            args.outline.obligations.map((o) => `${o.constraintId}(${o.mode})`).join("、")
          : "- 本章义务：无",
        "",
        "## 正文",
        args.text,
        "",
        "## 输出",
        "只抽正文里确实发生的变化。每条都要能指回正文原句。",
      ].join("\n"),
    },
  ];

  const res = await callStructured({
    cfg: args.cfg,
    messages,
    schema: ChapterExtractSchema,
    runId: args.runId,
    stepId: args.stepId,
    jsonMode: args.cfg.jsonMode,
    maxRepair: 2,
    signal: args.signal,
  });

  return res.data;
}
