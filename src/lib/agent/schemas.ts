import { z } from "zod";

/**
 * 章纲契约。
 *
 * 这一份是"给机器校验的契约"；SKILL.md 里那份 JSON 是"给模型读的契约"。
 * 两者必须同步——真实项目里通常由 zod 反推 JSON Schema 再注入 prompt，
 * 这里保持手写双份，是为了让差异显式可见（也是 Eval 要盯的地方）。
 *
 * 设计要点：
 *   1. 凡是"必须发生"的事，都要成为**字段**，不能只写在散文约束里。
 *      散文里的约束没有兑现位，模型会用叙事逻辑把它合理化解掉。
 *   2. 凡是"强弱/量级"的判断，都要成为**跨字段的确定性校验**。
 *      只写"代价更重"，模型会给出和基准一样重的代价——因为它没有可比基准。
 *   3. 凡是"该不该做某件事"的判断，都是**作者决策**，不能交给模型。
 *      只加惩罚不加许可，模型会选最省事的合规路径（干脆不做），剧情随之消失。
 */

export type RuleBreakPolicy = "auto" | "forbid" | "require";

const OutlineObject = z.object({
  title: z.string().min(2).max(30),
  coreEvent: z.string().min(4),
  beats: z.array(z.string().min(4)).min(3).max(10),
  characters: z.array(z.string().min(1)).default([]),
  threadsToPlant: z.array(z.string().min(2)).default([]),
  threadsToPayoff: z.array(z.string().min(2)).default([]),
  emotion: z.string().min(2).default(""),
  hook: z.string().min(2),
  targetWords: z.number().int().min(500).max(6000).default(2600),

  /**
   * 本章必须兑现的代价，具体到"写成什么样"。
   * 单独成字段而不是塞进 beats，是为了在正文阶段能作为硬性要求单独列出，
   * 避免它被当成"可选的一拍"而被跳过。
   */
  costBeat: z.string().min(6),

  /** 代价等级。与 ruleBreaks 构成跨字段校验。 */
  costTier: z.enum(["baseline", "escalated"]),

  /** 相对「基准代价」重在哪里。baseline 时可留空。 */
  costDelta: z.string().default(""),

  /** 本章计划破的戒，以及必须在同一场景内兑现的反噬。空数组 = 不破戒。 */
  ruleBreaks: z
    .array(
      z.object({
        rule: z.string().min(2),
        consequence: z.string().min(6),
      }),
    )
    .default([]),

  /**
   * 本章代价依据的世界规则名。
   * 存在的意义：防止模型"发明"代价——包括把没破的那条规则的惩罚挪用过来。
   * 规则表是权威，代价只能从表里取，不能临场创作。
   */
  costSource: z.string().default(""),

  assumptions: z.array(z.string()).default([]),
});

/**
 * 按"破戒策略"构建校验器。
 *
 * policy 由作者给，不由模型猜：
 *   forbid  —— 本章不得破戒（ruleBreaks 必须为空）
 *   require —— 本章必须破戒（ruleBreaks 不得为空，逼模型不要回避冲突）
 *   auto    —— 由模型判断（默认）
 */
export const buildChapterOutlineSchema = (
  policy: RuleBreakPolicy = "auto",
  ruleNames: string[] = [],
) =>
  OutlineObject.superRefine((val, ctx) => {
    // 破戒 + 反噬至少要占两拍，否则必然被压成一句带过
    if (val.ruleBreaks.length > 0 && val.beats.length < 5) {
      ctx.addIssue({
        code: "custom",
        path: ["beats"],
        message: "声明了 ruleBreaks 时，beats 至少 5 拍，需为「破戒」与「反噬」各留一拍",
      });
    }

    // 代价不能是空话
    if (/^无|^没有|^不适用|^n\/a/i.test(val.costBeat.trim())) {
      ctx.addIssue({
        code: "custom",
        path: ["costBeat"],
        message: "costBeat 不能声明为「无」。代价可以很小，但必须能被写出来",
      });
    }

    // 跨字段校验一：破戒必须升级代价等级
    if (val.ruleBreaks.length > 0 && val.costTier !== "escalated") {
      ctx.addIssue({
        code: "custom",
        path: ["costTier"],
        message: "本章声明了 ruleBreaks，costTier 必须是 escalated——破戒的代价必须高于常规",
      });
    }

    // 跨字段校验二：升级必须说清"重在哪一维"
    if (val.costTier === "escalated" && val.costDelta.trim().length < 8) {
      ctx.addIssue({
        code: "custom",
        path: ["costDelta"],
        message:
          "costTier 为 escalated 时，costDelta 必须写清升级维度（持续时间 / 不可逆后果 / 波及他人），不能留空",
      });
    }

    // 跨字段校验三：没破戒就不能虚报升级代价
    if (val.ruleBreaks.length === 0 && val.costTier === "escalated") {
      ctx.addIssue({
        code: "custom",
        path: ["costTier"],
        message: "未声明 ruleBreaks 却标了 escalated——无破戒时只能付基准代价",
      });
    }

    // 作者指令：本章必须破戒
    if (policy === "require" && val.ruleBreaks.length === 0) {
      ctx.addIssue({
        code: "custom",
        path: ["ruleBreaks"],
        message:
          "作者指定本章必须破戒，但 ruleBreaks 为空。不允许通过回避破戒来规避代价——那是偏离章纲，不是合规",
      });
    }

    // 作者指令：本章不得破戒
    if (policy === "forbid" && val.ruleBreaks.length > 0) {
      ctx.addIssue({
        code: "custom",
        path: ["ruleBreaks"],
        message: "作者指定本章不得破戒，请把破戒情节留到后续章节",
      });
    }

    // 代价必须来自已定义的世界规则：不许发明，也不许挪用别条规则的惩罚
    if (val.ruleBreaks.length > 0 && ruleNames.length > 0) {
      const source = val.costSource.trim();
      if (!ruleNames.includes(source)) {
        ctx.addIssue({
          code: "custom",
          path: ["costSource"],
          message:
            `costSource 必须是已定义的世界规则之一（${ruleNames.join(" / ")}），当前是「${source}」。` +
            "禁止发明新的惩罚，也禁止把没有被破的规则的惩罚挪用过来——" +
            "例如破了「不问死者是谁」，却罚「失聪半日」（那是「止响之限」的惩罚）",
        });
      }
    }
  });

export const ChapterOutlineSchema = buildChapterOutlineSchema("auto");

export type ChapterOutline = z.infer<typeof OutlineObject>;
