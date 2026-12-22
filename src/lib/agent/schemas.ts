import { z } from "zod";
import type { Constraint, ProjectManifest } from "../project/manifest";
import { SceneTypeSchema } from "../cards/schema";

/**
 * 章纲契约。
 *
 * 与早期版本的差别：不再有 costTier / costBeat / costDelta / costSource / ruleBreaks 这些
 * **领域字段**。改成通用的 `obligations[]`——一条约束一条记录，N 条也不改契约。
 *
 * 教训（真实踩过的）：
 *   1. 按"内容"刻槽，每加一种约束就得加一组字段，框架会被各书私货塞满。
 *   2. 只加惩罚不加许可，模型会选最省事的合规路径——干脆不破戒，剧情随之消失。
 *   3. 判据不能让生成者看见，否则它开始"应试作文"。
 */

/** 作者给本章的约束意图。是作者决策，不是模型决策。 */
export const ChapterIntentSchema = z.object({
  mode: z.enum(["auto", "none", "must"]).default("auto"),
  constraintIds: z.array(z.string()).default([]),
});
export type ChapterIntent = z.infer<typeof ChapterIntentSchema>;

export const ObligationSchema = z.object({
  /** 引用 constraints.json 里的 id */
  constraintId: z.string().min(1),
  /** honor = 本章遵守（付守规代价）；breach = 本章违反（付违约代价） */
  mode: z.enum(["honor", "breach"]),
  /** 本章怎么落地，写到画面级 */
  plan: z.string().min(8),
  /** 读者能验证的证据（画面，不是解释） */
  evidence: z.string().min(4),
  /** 仅当 mode=breach 且该约束有 cost 时必填：比守规代价重在哪一维 */
  escalation: z.string().default(""),
});

export type Obligation = z.infer<typeof ObligationSchema>;

/**
 * 标题归一化：去掉外层的引号/括号/空白，便于"逐字匹配"。
 *
 * 真实踩过：上下文里线索渲染成「半枚铜钥匙」，模型回收时把「」一起抄了进来，
 * 精确匹配全部失败——这是**渲染格式诱导**的契约违约，不是模型看不懂。
 */
export function normalizeTitle(raw: string): string {
  return raw
    .trim()
    .replace(/^[「『"'《【\[]+/, "")
    .replace(/[」』"'》】\]]+$/, "")
    .replace(/\s+/g, "")
    .trim();
}

/**
 * 章末事实抽取契约。
 *
 * 这是"世界状态"的唯一写入入口，所以设计得很保守：
 *   - 用**名字**而不是 id（模型只认识名字；id 由代码解析，解析不到就丢弃）
 *   - 每条变化必须带 evidence（引用正文原句），逼它只在正文支持时才记录
 *   - 只有 4 种动作，不接受自由发挥
 *
 * 为什么不直接用正文做状态：正文是叙事，状态是事实。混在一起，后面的章节会读到
 * "修辞上成立、事实上不存在"的设定。
 */
export const ChapterExtractSchema = z.object({
  /** 一句话概括本章发生了什么（供后续上下文/摘要使用） */
  summary: z.string().min(10).max(200),

  characterChanges: z
    .array(
      z.object({
        name: z.string().min(1),
        /** 状态增量：键值对，会 merge 进 characters.state */
        stateDelta: z
          .array(z.object({ key: z.string().min(1), value: z.string() }))
          .default([]),
        /** 本章学到的新信息，追加到 knows */
        knowledgeGained: z.array(z.string().min(1)).default([]),
        /** 目标发生变化时填写，空表示不变 */
        goalChange: z.string().default(""),
        /** 正文依据（引用原句或明确描述） */
        evidence: z.string().min(4),
      }),
    )
    .default([]),

  threadChanges: z
    .array(
      z.object({
        /** 已有线索用标题逐字匹配；新埋的伏笔 action=plant */
        threadTitle: z.string().min(1),
        /**
         * 只有三种观察得到的动作。
         * `dormant` 被**刻意移除**：休眠是作者的决定，不是观察结果。
         * 本章没提到的线索，直接不记录即可——"没发生"不需要记一条事件。
         */
        action: z.enum(["advance", "payoff", "plant"]),
        note: z.string().default(""),
        evidence: z.string().min(4),
      }),
    )
    .default([]),

  /**
   * 情境事实：**不属于角色自身**、但最近几章需要"接得上"的东西。
   *
   * 判据：如果这条事实在角色离开后依然成立，它就不是角色状态。
   *   ✅「棚屋门板外侧有一枚湿的泥手印」→ 场景事实
   *   ✅「城内当夜戒严，巷口设了卡」→ 世界事实
   *   ❌「沈砚左耳听不见」→ 那是角色属性，写进 characterChanges
   */
  sceneFacts: z
    .array(
      z.object({
        /** 归属：地点名（棚屋、河滩）或「全城」这类范围 */
        subject: z.string().min(1).max(12),
        text: z.string().min(4).max(60),
        evidence: z.string().min(4),
      }),
    )
    .default([]),
});

export type ChapterExtract = z.infer<typeof ChapterExtractSchema>;

const OutlineObject = z.object({
  title: z.string().min(2).max(30),
  coreEvent: z.string().min(4),
  beats: z.array(z.string().min(4)).min(3).max(10),
  characters: z.array(z.string().min(1)).default([]),

  /**
   * 本章要**新引入**的角色。不能直接写进 characters —— 无名无姓的临时角色
   * 会让世界越来越糊。这里声明，批准时才建档。
   */
  newCharacters: z
    .array(
      z.object({
        name: z.string().min(1).max(20),
        /** 展示用，不参与校验逻辑——放宽，别为长度打断生成 */
        role: z.string().max(40).default("配角"),
        goal: z.string().max(120).default(""),
      }),
    )
    .max(3, "一章最多引入 3 个新角色")
    .default([]),
  threadsToPlant: z
    .array(
      z
        .string()
        .min(2)
        .max(20, "伏笔标题不超过 20 字——它是钩子，不是摘要；细节放正文"),
    )
    .max(3, "一章最多埋 3 条新伏笔，多了读者记不住")
    .default([]),
  threadsToPayoff: z.array(z.string().min(2)).default([]),
  emotion: z.string().min(2).default(""),
  /** 本章主要场景类型（1~3 类），用于正文阶段从风格卡按场景动态挑选 exemplar */
  sceneTypes: z.array(SceneTypeSchema).max(3).default([]),
  hook: z.string().min(2),
  targetWords: z.number().int(),

  /**
   * 通用的义务槽。
   * 允许为空：过渡章、人物深化章、第四面墙互动章不该被强制塞义务，
   * 否则整本书会退化成"每章都必须出大事"的流水线。
   */
  obligations: z.array(ObligationSchema).default([]),

  assumptions: z.array(z.string()).default([]),
});

export type ChapterOutline = z.infer<typeof OutlineObject>;

/**
 * 按"本章意图 + 项目法条"构建校验器。
 *
 * 为什么校验要拿到 manifest：约束是数据，不是代码。
 * 只有拿到 manifest，才能判断"这条约束是否存在""它有没有 cost facet"——
 * 也就才能把原来那几个 cost 专用字段的校验，换成对所有约束通用的校验。
 */
export const buildChapterOutlineSchema = (args: {
  intent: ChapterIntent;
  manifest: ProjectManifest;
  /** 合并外部结构卡与覆盖层后的生效约束清单；未传时退回 manifest.constraints */
  effectiveConstraints?: Constraint[];
  /** 已建档角色名。给了就在章纲阶段校验引用，而不是等到验收。 */
  characterNames?: string[];
  /** 可在本章回收的线索标题。同上。 */
  threadTitles?: string[];
}) =>
  OutlineObject.superRefine((val, ctx) => {
    const { intent, manifest, characterNames, threadTitles } = args;
    const pool = args.effectiveConstraints ?? manifest.constraints;
    const byId = new Map<string, Constraint>(pool.map((c) => [c.id, c]));

    // 1) id 不得重复
    const seen = new Set<string>();
    for (const o of val.obligations) {
      if (seen.has(o.constraintId)) {
        ctx.addIssue({
          code: "custom",
          path: ["obligations"],
          message: `约束 ${o.constraintId} 重复出现，一条约束只能有一条义务`,
        });
      }
      seen.add(o.constraintId);
    }

    // 2) 不得发明约束
    for (const o of val.obligations) {
      if (!byId.has(o.constraintId)) {
        ctx.addIssue({
          code: "custom",
          path: ["obligations"],
          message:
            `约束 ${o.constraintId} 不存在。只能用生效约束清单里已定义的 id：` +
            pool.map((c) => c.id).join(" / "),
        });
      }
    }

    // 3) 违反有代价的约束，必须写清升级维度
    for (const o of val.obligations) {
      const c = byId.get(o.constraintId);
      if (!c) continue;
      if (o.mode === "breach" && c.cost && o.escalation.trim().length < 8) {
        ctx.addIssue({
          code: "custom",
          path: ["obligations"],
          message:
            `违反「${c.name}」时 escalation 必填，且要写清比守规代价重在哪一维` +
            "（持续时间更长 / 不可逆后果 / 波及他人）",
        });
      }
    }

    // 4) 作者意图：本章不得违反任何约束
    if (intent.mode === "none") {
      const breach = val.obligations.filter((o) => o.mode === "breach");
      if (breach.length > 0) {
        ctx.addIssue({
          code: "custom",
          path: ["obligations"],
          message: `作者指定本章不得违反任何约束，但 ${breach.map((b) => b.constraintId).join("、")} 被标为 breach`,
        });
      }
    }

    // 5) 作者意图：本章必须违反指定约束
    if (intent.mode === "must") {
      for (const id of intent.constraintIds) {
        const hit = val.obligations.find((o) => o.constraintId === id);
        if (!hit || hit.mode !== "breach") {
          ctx.addIssue({
            code: "custom",
            path: ["obligations"],
            message:
              `作者指定本章必须违反「${id}」，但 obligations 里没有对应的 breach 记录。` +
              "不允许通过回避冲突来规避代价——那是偏离章纲，不是合规",
          });
        }
      }
    }

    // 6) 字数落在本项目设定的区间内
    const { min, max } = manifest.defaults.targetWords;
    if (val.targetWords < min || val.targetWords > max) {
      ctx.addIssue({
        code: "custom",
        path: ["targetWords"],
        message: `targetWords 必须在 ${min}~${max} 之间（见 constraints.json 的 defaults）`,
      });
    }

    // 7) 引用校验前移：章纲阶段就挡掉不存在的角色与线索
    //    守则：能在"生成该产物"的阶段校验，就不要拖到"验收"阶段——
    //    前者会触发契约自修复，后者只会把整章判死。
    const declared = new Set(val.newCharacters.map((c) => c.name));
    if (characterNames && characterNames.length > 0) {
      for (const name of val.characters) {
        if (!characterNames.includes(name) && !declared.has(name)) {
          ctx.addIssue({
            code: "custom",
            path: ["characters"],
            message:
              `角色「${name}」未建档。可用：${characterNames.join(" / ")}。` +
              "如果要引入新角色，写进 newCharacters（最多 3 个），不要直接塞进 characters。",
          });
        }
      }
      for (const c of val.newCharacters) {
        if (characterNames.includes(c.name)) {
          ctx.addIssue({
            code: "custom",
            path: ["newCharacters"],
            message: `「${c.name}」已建档，请直接写进 characters，不要重复声明`,
          });
        }
      }
    }

    if (threadTitles && val.threadsToPayoff.length > 0) {
      const normalized = new Map(threadTitles.map((t) => [normalizeTitle(t), t]));
      for (const raw of val.threadsToPayoff) {
        if (!normalized.has(normalizeTitle(raw))) {
          ctx.addIssue({
            code: "custom",
            path: ["threadsToPayoff"],
            message:
              `线索「${raw}」不存在，必须逐字匹配（不要加引号或括号）。可用：` +
              `${threadTitles.join(" / ")}。如果找不到匹配，就把 threadsToPayoff 留成空数组，不要编造标题。`,
          });
        }
      }
    }
  });
