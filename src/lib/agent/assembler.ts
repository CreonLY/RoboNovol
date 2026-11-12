import type { ChatMessage } from "../llm/gateway";
import { estimateTokens } from "../llm/gateway";
import type { CharacterRow, ProjectRow, ThreadRow } from "../db";
import type { Constraint } from "../project/manifest";
import type { ChapterOutline, RuleBreakPolicy } from "./schemas";
import { loadConstitution, loadDraftSkill, loadOutlineSkill } from "./prompts";

/**
 * Context Assembler —— 全书最核心的 200 行。
 *
 * 它解决一个问题：把"一个 200 万字的故事"压缩成"一次调用能装下的 1 万 token"。
 * 类比后端：不是把整张表 SELECT * 进内存，而是先做 projection + 索引 + 缓存。
 *
 * 分层（从稳定到易变）：
 *   L0 宪章/规则   —— 永不变，常驻 system
 *   L1 结构化状态  —— 人物卡、线索表，来自 SQLite，权威事实
 *   L2 风格样本    —— 决定"怎么写"，可裁剪
 *   L3 局部上下文  —— 前文结尾 + 本章章纲，最易变
 * 预算超了，从 L2 开始砍：它是"锦上添花"，L1 砍了会崩人设。
 */

export const DEFAULT_TOKEN_BUDGET = 12_000;

const OPTIONAL_SHARE = 0.35;

export type StoryState = {
  project: ProjectRow;
  characters: CharacterRow[];
  openThreads: ThreadRow[];
  constraints: Constraint[];
  previousTail: string;
  nextIdx: number;
};

export type ContextSection = {
  name: string;
  chars: number;
  tokens: number;
  optional: boolean;
};

export type Assembled = {
  messages: ChatMessage[];
  sections: ContextSection[];
  totalTokens: number;
  budget: number;
};

type Sec = { name: string; content: string; optional?: boolean };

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

function clip(text: string, maxChars: number): string {
  if (text.length <= maxChars) return text;
  return `${text.slice(0, maxChars)}\n…（此处截断）`;
}

function renderCharacters(characters: CharacterRow[]): string {
  if (characters.length === 0) {
    return "（尚未建立人物档案。本章只能使用【本章要求】里点名的角色，并在 assumptions 中说明。）";
  }
  return characters
    .map((c) => {
      const knows = parseList(c.knows);
      const doesnt = parseList(c.doesnt_know);
      const constraints = parseList(c.constraints);
      const lines = [`### ${c.name}（${c.role}）`];
      if (c.goal) lines.push(`- 当前目标：${c.goal}`);
      if (knows.length) lines.push(`- 已知：${knows.join("；")}`);
      if (doesnt.length) lines.push(`- 不知道（重要）：${doesnt.join("；")}`);
      if (constraints.length) lines.push(`- 行为铁律：${constraints.join("；")}`);
      // state 是"会变的量"，必须进上下文——否则模型不知道主角已经重伤、已经透支、已经快疯
      const stateEntries = Object.entries(parseRecord(c.state));
      if (stateEntries.length) {
        lines.push(
          `- 当前状态：${stateEntries.map(([k, v]) => `${k}=${String(v)}`).join("；")}`,
        );
      }
      return lines.join("\n");
    })
    .join("\n\n");
}

/**
 * 项目约束：必须逐条、结构化地进上下文。
 *
 * 为什么不能只写在 premise 散文里：
 *   散文里的规则没有"基准代价"和"违约代价"的对照，模型无法判断"更重"是什么意思，
 *   于是它会给出与常规等价的代价，并且自认为完全合规。
 */
export function renderConstraints(constraints: Constraint[]): string {
  if (constraints.length === 0) {
    return "（本书未定义约束。若本章出现戒律、代价、能力上限，必须写进 assumptions。）";
  }
  return constraints
    .map((c) => {
      const lines = [`### ${c.id}｜${c.name}`, `- 规则：${c.statement}`];
      if (c.cost) {
        if (c.cost.baseline) lines.push(`- 守规代价（每次触发的固定价）：${c.cost.baseline}`);
        lines.push(`- 违约代价（在守规代价之上叠加，不是替代）：${c.cost.violation}`);
        lines.push(`- 升级判据：${c.cost.escalation}`);
        lines.push("- 注意：代价只能取自本条的「违约代价」，不得新增惩罚项，也不得挪用其他约束的惩罚");
      }
      return lines.join("\n");
    })
    .join("\n\n");
}

function renderThreads(threads: ThreadRow[], nextIdx: number): string {
  if (threads.length === 0) return "（暂无未回收线索。）";
  return threads
    .map((t) => {
      const overdue =
        t.planned_payoff_ch !== null && t.planned_payoff_ch < nextIdx ? "【已逾期】" : "";
      const meta = [
        t.type === "main" ? "主线" : t.type === "sub" ? "支线" : "伏笔",
        t.planted_chapter !== null ? `埋于第 ${t.planted_chapter} 章` : null,
        t.planned_payoff_ch !== null ? `计划第 ${t.planned_payoff_ch} 章回收` : null,
      ]
        .filter(Boolean)
        .join(" / ");
      return `- ${overdue}「${t.title}」（${meta}）${t.detail ? `：${t.detail}` : ""}`;
    })
    .join("\n");
}

function toSections(sections: Sec[]): ContextSection[] {
  return sections
    .filter((s) => s.content.trim().length > 0)
    .map((s) => ({
      name: s.name,
      chars: s.content.length,
      tokens: estimateTokens(s.content),
      optional: s.optional ?? false,
    }));
}

/**
 * 预算控制：只有 optional 段会被裁剪，且从最大的开始裁。
 * 确定性、可预测——不要指望"模型自己忽略无关信息"，它不会。
 */
function fitBudget(sections: Sec[], budget: number): Sec[] {
  const total = () => sections.reduce((sum, s) => sum + estimateTokens(s.content), 0);
  if (total() <= budget) return sections;

  const working = sections.map((s) => ({ ...s }));
  const optionalBudget = Math.max(200, budget * OPTIONAL_SHARE);
  let optionalTotal = working
    .filter((s) => s.optional)
    .reduce((sum, s) => sum + estimateTokens(s.content), 0);

  while (optionalTotal > optionalBudget) {
    const target = working
      .filter((s) => s.optional && s.content.length > 80)
      .sort((a, b) => b.content.length - a.content.length)[0];
    if (!target) break;
    target.content = clip(target.content, Math.floor(target.content.length * 0.6));
    optionalTotal = working
      .filter((s) => s.optional)
      .reduce((sum, s) => sum + estimateTokens(s.content), 0);
  }
  return working;
}

function build(
  systemParts: string[],
  sections: Sec[],
  budget: number,
): Assembled {
  const fitted = fitBudget(sections, budget);
  const userBody = fitted
    .filter((s) => s.content.trim().length > 0)
    .map((s) => `## ${s.name}\n${s.content}`)
    .join("\n\n");

  const messages: ChatMessage[] = [
    { role: "system", content: systemParts.join("\n\n---\n\n") },
    { role: "user", content: userBody },
  ];

  const report = toSections(fitted);
  return {
    messages,
    sections: report,
    totalTokens: report.reduce((sum, s) => sum + s.tokens, 0),
    budget,
  };
}

/**
 * 正文阶段的硬性要求。
 *
 * 代价的量纲不能交给模型估：只写"代价更重"，它会给出一份和基准等价的代价，
 * 并且自认为合规。所以这里必须给出**可比基准**和**升级的判定维度**，
 * 让"更重"变成一个可被检查的命题，而不是形容词。
 */
function buildHardRequirements(state: StoryState, outline: ChapterOutline): string {
  const baseline = state.constraints
    .filter((c) => c.cost?.baseline?.trim())
    .map((c) => `「${c.name}」${c.cost?.baseline}`)
    .join("\n");

  const costBlock =
    outline.costTier === "escalated"
      ? [
          "【代价等级：破戒级（escalated）】",
          baseline ? `- 基准代价（必须照付，不是替代）：\n${baseline}` : "- 基准代价：见【世界硬规则】",
          `- 本章升级增量：${outline.costDelta}`,
          "- 读者必须能明确判断：这一次比常规更重。至少满足并写出一项：",
          "  a) 持续时间显著长于基准；",
          "  b) 多出一个不可逆后果（基准会消退，这个不会）；",
          "  c) 波及他人，不只是他自己扛。",
          "- 禁止：把基准代价原样复述一遍，就当作「更重」。",
        ].join("\n")
      : [
          "【代价等级：常规（baseline）】",
          baseline ? `- 基准代价：\n${baseline}` : "- 基准代价：见【世界硬规则】",
          "- 必须写出完整的持续时长与体感，不许一句带过；但不得擅自升级。",
        ].join("\n");

  return [
    `- 目标字数：约 ${outline.targetWords} 字`,
    "",
    "【必须兑现的代价】不可省略、不可后移、不可用一句话带过：",
    outline.costBeat,
    "",
    costBlock,
    "",
    "【代价的写法】必须包含一个只有这场死法、这个人才成立的细节。",
    "禁止通用痛苦模板：跪倒、咬紧牙关、冷汗、指节发白、喉咙发腥。",
    "写不出这种细节，说明代价还没想清楚，应回章纲阶段重想。",
    "",
    "【破戒与反噬】" +
      (outline.ruleBreaks.length === 0
        ? "本章不破戒。若正文中让角色违反任何戒律或世界规则，必须当场写出反噬，不允许无代价越界。"
        : "本章破戒，破戒与反噬必须在同一场景内完成：\n" +
          outline.ruleBreaks.map((b) => `- 破「${b.rule}」→ 反噬：${b.consequence}`).join("\n")),
    "",
    "【写作顺序】beats 依次落地 → 兑现代价 → 最后才落章末钩子：" + outline.hook,
    "",
    "【禁止】不允许把戒律解释成「情有可原」或「其实可以不遵守」；" +
      "不允许用叙事逻辑为规则开脱。规则若被违反，代价必须落到纸面上。",
    "- 直接开始写正文，不要标题、不要说明",
  ].join("\n");
}

/**
 * 破戒策略：这是**作者决策**，不是模型决策。
 *
 * 为什么必须有这个开关：一旦"破戒"被标成 escalated + 至少 5 拍，
 * 模型的最优解就变成"干脆不破戒"——省事、零风险、还能通过校验。
 * 剧情里的关键冲突会因此被悄悄抹掉。惩罚之外必须给出许可。
 */
const POLICY_TEXT: Record<RuleBreakPolicy, string> = {
  require:
    "【本章破戒策略：必须破戒】本章必须让至少一个角色违反【世界硬规则】中的戒律，并当场写出反噬。" +
    "不要因为代价高就回避——回避破戒等于偏离章纲，是最严重的失败。",
  forbid:
    "【本章破戒策略：禁止破戒】本章任何角色都不得违反戒律。把越界情节留给后续章节。",
  auto:
    "【本章破戒策略：自行判断】只有情节确实需要时才破戒；但不要为了逃避代价而削弱冲突、" +
    "更不要把该发生的破戒改写成一个更安全的替代情节。",
};

/** 章纲阶段：需要"看得到全局"，所以带全部未回收线索和前文结尾。 */
export function assembleOutlineContext(
  state: StoryState,
  brief: string,
  budget = DEFAULT_TOKEN_BUDGET,
  policy: RuleBreakPolicy = "auto",
): Assembled {
  const sections: Sec[] = [
    {
      name: "作品设定",
      content: [
        `标题：${state.project.title}`,
        state.project.genre ? `题材：${state.project.genre}` : "",
        state.project.premise ? `核心设定：${state.project.premise}` : "",
      ]
        .filter(Boolean)
        .join("\n"),
    },
    {
      name: "项目约束（法条，见 constraints.json）",
      content:
        renderConstraints(state.constraints) +
        "\n\n【使用纪律】代价只能取自某条约束已定义的「违约代价」。\n" +
        "禁止发明新的惩罚项，也禁止把没被违反的那条约束的惩罚挪用过来" +
        "（例如破了「不问死者是谁」，却罚「失聪半日」——那是「止响之限」的惩罚）。",
    },
    {
      name: "风格样本（仅用于判断节奏与语感）",
      content: state.project.style_sample
        ? clip(state.project.style_sample, 1500)
        : "（作者未提供样本，按网文通用节奏处理：短段落、强钩子、多对话。）",
      optional: true,
    },
    { name: "人物档案", content: renderCharacters(state.characters) },
    { name: "未回收线索", content: renderThreads(state.openThreads, state.nextIdx) },
    {
      name: "前文结尾",
      content: state.previousTail
        ? clip(state.previousTail, 1200)
        : "（这是第一章，没有前文。）",
      optional: true,
    },
    {
      name: "本章要求",
      content: [
        `即将撰写：第 ${state.nextIdx} 章`,
        brief.trim() ? `作者要求：${brief.trim()}` : "作者未提出额外要求，按已有线索自然推进。",
        "",
        POLICY_TEXT[policy],
      ].join("\n"),
    },
  ];

  return build([loadConstitution(), loadOutlineSkill()], sections, budget);
}

/** 正文阶段：不再需要全部线索（只要本章要用的），但要强化信息边界与字数。 */
export function assembleDraftContext(
  state: StoryState,
  outline: ChapterOutline,
  budget = DEFAULT_TOKEN_BUDGET,
): Assembled {
  const relevantThreads = state.openThreads.filter(
    (t) =>
      outline.threadsToPayoff.includes(t.title) ||
      outline.threadsToPlant.some((p) => p.includes(t.title) || t.title.includes(p)),
  );

  const sections: Sec[] = [
    {
      name: "作品设定",
      content: [
        `标题：${state.project.title}`,
        state.project.genre ? `题材：${state.project.genre}` : "",
        state.project.premise ? `核心设定：${state.project.premise}` : "",
      ]
        .filter(Boolean)
        .join("\n"),
    },
    {
      name: "项目约束（含代价梯度，违反即重写）",
      content: renderConstraints(state.constraints),
    },
    {
      name: "风格样本（模仿其句长与对话密度，不要抄内容）",
      content: state.project.style_sample
        ? clip(state.project.style_sample, 2000)
        : "（作者未提供样本，按网文通用语感：短句为主、对话驱动。）",
      optional: true,
    },
    { name: "人物档案（注意每个人的「不知道」）", content: renderCharacters(state.characters) },
    ...(relevantThreads.length
      ? [
          {
            name: "本章涉及的线索",
            content: renderThreads(relevantThreads, state.nextIdx),
          },
        ]
      : []),
    {
      name: "本章章纲（硬约束，beats 必须全部落地）",
      content: "```json\n" + JSON.stringify(outline, null, 2) + "\n```",
    },
    {
      name: "前文结尾（衔接语气，不要复述）",
      content: state.previousTail
        ? clip(state.previousTail, 1500)
        : "（这是第一章，没有前文。）",
      optional: true,
    },
    {
      name: "硬性要求（违反即重写）",
      content: buildHardRequirements(state, outline),
    },
  ];

  return build([loadConstitution(), loadDraftSkill()], sections, budget);
}
