import type { Verdict } from "./critic-core";
import type { ChapterOutline } from "./schemas";

/**
 * 事件契约。
 *
 * 为什么不用 Record<string, unknown>：
 *   事件类型是一个隐式的联合，全靠生产方（workflow）和消费方（page.tsx）
 *   手工对齐字符串。打错一个字母编译器不报错，只会静默失效。
 *   显式联合之后，消费方的 switch 有穷尽性检查，漏处理一个分支就编译失败。
 *
 * 这是 TypeScript 相对 Java 的一个优势：不需要为每种事件写一个类 + 继承层次，
 * 一个可辨识联合（discriminated union）+ 字面量 type 就够了。
 */

export type StepStatus = "running" | "done" | "failed";

export type ContextSectionReport = {
  name: string;
  chars: number;
  tokens: number;
  optional: boolean;
};

export type UsageReport = {
  promptTokens: number;
  completionTokens: number;
};

export type AgentEvent =
  /** 任务开始 */
  | { type: "run"; runId: string; chapterIdx: number }
  /** 续跑：从哪个 step 开始 */
  | { type: "resumed"; runId: string; fromStep: string; chapterIdx: number }
  /** 某个 step 的生命周期 */
  | {
      type: "step";
      name: string;
      seq: number;
      status: StepStatus;
      stepId: string;
      error?: string;
    }
  /** 上下文装配报告 */
  | {
      type: "context";
      step: string;
      sections: ContextSectionReport[];
      totalTokens: number;
      budget: number;
    }
  /** 章纲通过契约校验 */
  | { type: "outline"; data: ChapterOutline; chapterId: string }
  /** 章纲待人工批准：流水线在此暂停 */
  | { type: "approval-required"; chapterId: string; chapterIdx: number; data: ChapterOutline }
  /** 正文增量 */
  | { type: "delta"; text: string }
  /** 增量落盘（崩溃后能捞回已生成的部分） */
  | { type: "checkpoint"; chapterId: string; chars: number }
  /** token 用量 */
  | { type: "usage"; usage: UsageReport }
  /** 校验判定。phase=recheck 表示这是重写之后的复验（只覆盖之前判 fail 的那些） */
  | { type: "verdicts"; verdicts: Verdict[]; phase?: "primary" | "recheck" }
  /** 代码做出的决策 */
  | { type: "decision"; action: "accept" | "rewrite" | "block"; reasons: string[] }
  /** 定向重写后的完整正文 */
  | { type: "revision"; text: string }
  /** 低于硬下限后的定向扩写结果（met=false 表示扩写后仍不达标） */
  | { type: "expanded"; text: string; words: number; met: boolean }
  /** 段落级局部去 AI 味润色结果 */
  | {
      type: "polished";
      text: string;
      replaced: number;
      rolledBack: number;
      beforeScore: number;
      afterScore: number;
      model: string;
    }
  /** 章末事实已写回（世界状态发生变化） */
  | {
      type: "state";
      updatedCharacters: number;
      updatedThreads: number;
      plantedThreads: number;
      sceneFacts: number;
      expired: number;
      skipped: string[];
    }
  | {
      type: "done";
      chapterId: string;
      chapterIdx: number;
      words: number;
      usage: UsageReport;
      decision: "accept" | "rewrite" | "block";
    }
  | { type: "error"; message: string };

/**
 * 事件发射器。由调用方注入（route 里是写 SSE 的闭包，测试里是数组收集器）。
 * 同步、fire-and-forget，保证事件顺序与调用顺序一致。
 */
export type Emit = (event: AgentEvent) => void;
