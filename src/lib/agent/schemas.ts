import { z } from "zod";

/**
 * 章纲契约。
 *
 * 这一份是"给机器校验的契约"；SKILL.md 里那份 JSON 是"给模型读的契约"。
 * 两者必须同步——真实项目里通常由 zod 反推 JSON Schema 再注入 prompt，
 * 这里保持手写双份，是为了让差异显式可见（也是 Eval 要盯的地方）。
 *
 * 设计要点：凡是"必须发生"的事，都要成为**字段**，不能只写在散文约束里。
 * 散文里的约束没有兑现位，模型会用叙事逻辑把它合理化解掉（真实踩过的坑）。
 */

export const ChapterOutlineSchema = z
  .object({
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
     * 本章必须兑现的代价 / 副作用，具体到"写成什么样"。
     * 单独成字段而不是塞进 beats，是为了在正文阶段能作为硬性要求单独列出，
     * 避免它被当成"可选的一拍"而被跳过。
     */
    costBeat: z.string().min(6),

    /**
     * 本章计划破的戒 / 越的界，以及必须在同一场景内兑现的反噬。
     * 空数组 = 本章不破戒。
     */
    ruleBreaks: z
      .array(
        z.object({
          rule: z.string().min(2),
          consequence: z.string().min(6),
        }),
      )
      .default([]),

    assumptions: z.array(z.string()).default([]),
  })
  .superRefine((val, ctx) => {
    // 确定性校验：破戒 + 反噬至少要占两拍，否则必然被压成一句带过
    if (val.ruleBreaks.length > 0 && val.beats.length < 5) {
      ctx.addIssue({
        code: "custom",
        path: ["beats"],
        message: "声明了 ruleBreaks 时，beats 至少 5 拍，需为「破戒」与「反噬」各留一拍",
      });
    }

    // 确定性校验：代价不能是空话
    if (/^无|^没有|^不适用|^n\/a/i.test(val.costBeat.trim())) {
      ctx.addIssue({
        code: "custom",
        path: ["costBeat"],
        message: "costBeat 不能声明为「无」。代价可以很小，但必须能被写出来；确实没有代价时，写具体原因",
      });
    }
  });

export type ChapterOutline = z.infer<typeof ChapterOutlineSchema>;
