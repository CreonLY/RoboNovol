import type { ChatMessage } from "../llm/gateway";
import { estimateTokens } from "../llm/gateway";
import type { CharacterRow, MemoryItemRow, ProjectRow, ThreadRow } from "../db";
import type { Constraint, ResolvedConstraints } from "../project/manifest";
import type { VolumeOutline } from "../story/bible";
import type { ResolvedStyleProfile } from "../cards/store";
import { renderStyleCardPrompt } from "../cards/style-compiler";
import type { ChapterIntent, ChapterOutline } from "./schemas";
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

export type ChapterSummaryItem = {
  idx: number;
  title: string;
  summary: string;
};

export type StoryState = {
  project: ProjectRow;
  characters: CharacterRow[];
  openThreads: ThreadRow[];
  constraints: Constraint[];
  /** 情境记忆：最近几章发生过、但还没升格成线索的事 */
  memories: MemoryItemRow[];
  /** 已确认的卷级骨架（阶段 2 产物，未确认不注入） */
  volumeOutline?: VolumeOutline | null;
  /** 前若干章的滚动摘要（按章序升序），填补"开书设定"与"上章结尾"之间的中程记忆空白 */
  recentSummaries?: ChapterSummaryItem[];
  /** 已挂载的风格卡配置（有则替代静态 style_sample，按场景动态注入 exemplar） */
  styleProfile?: ResolvedStyleProfile | null;
  /** 已挂载的结构卡章型模板（供章纲组织节奏参考） */
  chapterPatterns?: ResolvedConstraints["chapterPatterns"];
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

/**
 * 情境记忆：最近几章的环境事实/关注点。
 *
 * 它的价值是"接得上"，不是"记得全"——所以只取最近若干条，并明确标注可能过期。
 * 注入太多会把本章章纲稀释掉。
 */
function renderMemories(items: MemoryItemRow[], currentIdx: number): string {
  if (items.length === 0) return "";
  return items
    .slice(0, 8)
    .map((m) => {
      const age = currentIdx - m.last_chapter;
      const when = age <= 1 ? "刚发生" : `${age} 章前`;
      return `- [${m.subject}] ${m.text}（${when}）`;
    })
    .join("\n");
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
      return `- ${overdue}${t.title}（${meta}）${t.detail ? `：${t.detail}` : ""}`;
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
 * 现在由 `obligations[]` 驱动，而不是 cost 专用字段：
 *   honor  → 写清守规代价
 *   breach → 写清违约代价 + 升级维度，且不得挪用别的约束的惩罚
 * obligations 为空（过渡章）时，仍然要求不得无代价越界。
 */
/**
 * 把章目标字数分解到每一拍。
 *
 * 为什么这么做：模型对"整章 3000 字"几乎没有执行力，对"这一拍写 500 字"有。
 * 这是 L0 的核心——给局部目标，不给总量指标。单拍上限 800，下限 300。
 */
function beatBudgetLines(outline: ChapterOutline): string[] {
  const n = Math.max(1, outline.beats.length);
  const per = Math.min(800, Math.max(300, Math.round(outline.targetWords / n)));
  const ceiling = Math.min(800, Math.round(per * 1.5));
  const floor = Math.max(300, Math.round(per * 0.7));
  return [
    `- 每拍约 ${per} 字（可浮动 ${floor}~${ceiling} 字），全章合计约 ${per * n} 字`,
    ...outline.beats.map((b, i) => `- beat${i + 1}（约 ${per} 字）：${b}`),
  ];
}

function buildHardRequirements(state: StoryState, outline: ChapterOutline): string {
  const byId = new Map(state.constraints.map((c) => [c.id, c]));

  const blocks = outline.obligations.map((o) => {
    const c = byId.get(o.constraintId);
    const name = c?.name ?? o.constraintId;
    const lines = [`【${o.mode === "breach" ? "违约" : "守规"}】${name}（${o.constraintId}）`];
    lines.push(`- 落地方式：${o.plan}`);
    lines.push(`- 读者可见的证据：${o.evidence}`);
    if (c?.cost) {
      if (o.mode === "breach") {
        if (c.cost.baseline) lines.push(`- 守规代价（必须照付，不是替代）：${c.cost.baseline}`);
        lines.push(`- 违约代价：${c.cost.violation}`);
        lines.push(`- 升级维度：${o.escalation}`);
        lines.push("- 读者必须能明确比较出：这次比守规代价重。禁止把守规代价复述一遍当作「更重」");
      } else {
        if (c.cost.baseline) lines.push(`- 守规代价：${c.cost.baseline}`);
        lines.push("- 写出完整的持续时长与体感，不许一句带过；但不得擅自升级");
      }
      lines.push("- 代价只能取自本条已定义的文字，不得新增惩罚，也不得挪用其他约束的惩罚");
    }
    return lines.join("\n");
  });

  const obligationsBlock = blocks.length
    ? blocks.join("\n\n")
    : [
        "【本章无约束义务（过渡章）】",
        "本章可以是人物深化、氛围、或第四面墙互动，不强制推进任何约束。",
        "但：不得违反任何约束；一旦违反，必须按 constraints.json 里的违约代价当场兑现。",
      ].join("\n");

  return [
    `- 目标字数：约 ${outline.targetWords} 字（这是硬指标，不是参考值）`,
    "",
    "【各拍字数配额】把总字数分解到每一拍——每一拍都要写够，不要前紧后松：",
    ...beatBudgetLines(outline),
    "",
    "【本章义务】不可省略、不可后移、不可用一句话带过：",
    "",
    obligationsBlock,
    "",
    "【代价的写法】必须包含一个只有这场死法、这个人才成立的细节。",
    "禁止通用痛苦模板：跪倒、咬紧牙关、冷汗、指节发白、喉咙发腥。",
    "写不出这种细节，说明代价还没想清楚，应回章纲阶段重想。",
    "",
    "【写作顺序】beats 依次落地 → 兑现义务与代价 → 最后才落章末钩子：" + outline.hook,
    "",
    "【禁止】不允许把戒律解释成「情有可原」或「其实可以不遵守」；" +
      "不允许用叙事逻辑为规则开脱。规则若被违反，代价必须落到纸面上。",
    "- 直接开始写正文，不要标题、不要说明",
  ].join("\n");
}

/**
 * 章节约束意图：这是**作者决策**，不是模型决策。
 *
 * 为什么必须有这个开关：一旦"违反约束"要付升级代价，
 * 模型的最优解就变成"干脆不违反"——省事、零风险、还能通过校验。
 * 剧情里的关键冲突会因此被悄悄抹掉。惩罚之外必须给出许可。
 */
const INTENT_TEXT: Record<ChapterIntent["mode"], string> = {
  must:
    "【本章约束意图：必须触发】本章必须违反作者指定的约束，并当场兑现违约代价。" +
    "不要因为代价高就回避——回避冲突等于偏离章纲，是最严重的失败。",
  none: "【本章约束意图：不得违反】本章任何角色都不得违反约束。把越界情节留给后续章节。",
  auto:
    "【本章约束意图：自行判断】只有情节确实需要时才违反约束；但不要为了逃避代价而削弱冲突、" +
    "更不要把该发生的越界改写成一个更安全的替代情节。",
};

function renderProjectBrief(project: ProjectRow): string {
  return [
    `标题：${project.title}`,
    project.genre ? `题材：${project.genre}` : "",
    project.premise ? `核心设定：${project.premise}` : "",
    project.theme ? `核心理念：${project.theme}` : "",
    project.reading_experience ? `预期阅读体验：${project.reading_experience}` : "",
  ]
    .filter(Boolean)
    .join("\n");
}

export type LocatedArc = {
  arcIndex: number;
  totalArcs: number;
  startChapter: number;
  endChapter: number;
  overflow: boolean;
  arc: VolumeOutline["arcs"][number];
  nextArc?: VolumeOutline["arcs"][number];
};

/**
 * 确定性卷纲定位：按各卷 estimatedChapters 累加区间，算出当前章落在第几卷。
 * 超出总估算章数时收敛到最后一卷并标记 overflow，不静默丢弃卷目标。
 */
export function locateCurrentArc(
  outline: VolumeOutline,
  chapterIdx: number,
): LocatedArc | null {
  if (!outline.arcs.length) return null;
  let cursor = 1;
  for (let i = 0; i < outline.arcs.length; i++) {
    const arc = outline.arcs[i];
    const startChapter = cursor;
    const endChapter = cursor + arc.estimatedChapters - 1;
    if (chapterIdx <= endChapter) {
      return {
        arcIndex: i + 1,
        totalArcs: outline.arcs.length,
        startChapter,
        endChapter,
        overflow: false,
        arc,
        nextArc: outline.arcs[i + 1],
      };
    }
    cursor = endChapter + 1;
  }
  const lastIdx = outline.arcs.length - 1;
  const last = outline.arcs[lastIdx];
  const endChapter = cursor - 1;
  const startChapter = endChapter - last.estimatedChapters + 1;
  return {
    arcIndex: lastIdx + 1,
    totalArcs: outline.arcs.length,
    startChapter,
    endChapter,
    overflow: true,
    arc: last,
  };
}

export function renderVolumeContext(
  outline: VolumeOutline | null | undefined,
  chapterIdx: number,
): string {
  if (!outline) return "";
  const located = locateCurrentArc(outline, chapterIdx);
  if (!located) return "";

  const { arc, arcIndex, totalArcs, startChapter, endChapter, overflow, nextArc } = located;
  const progress = overflow
    ? `已超出规划区间（预计第 ${startChapter}~${endChapter} 章，当前第 ${chapterIdx} 章），请尽快收束本卷`
    : `预计第 ${startChapter}~${endChapter} 章（本章为卷内第 ${Math.max(1, chapterIdx - startChapter + 1)}/${arc.estimatedChapters} 章）`;

  const lines = [
    `全书规划约 ${outline.totalChapters} 章｜当前进度：第 ${arcIndex}/${totalArcs} 卷「${arc.title}」（${progress}）`,
    `- 本卷核心目标：${arc.goal}`,
    `- 本卷关键事件：${arc.keyEvents.join("；")}`,
  ];
  if (arc.opensThreads.length) {
    lines.push(`- 本卷待开启线索：${arc.opensThreads.join("、")}`);
  }
  if (nextArc) {
    lines.push(`- 下一卷衔接预告：「${nextArc.title}」——${nextArc.goal}`);
  }
  return lines.join("\n");
}

export function renderRecentSummaries(
  summaries: ChapterSummaryItem[] | undefined,
  maxItems = 8,
): string {
  if (!summaries || summaries.length === 0) return "";
  return summaries
    .slice(-maxItems)
    .map((s) => `- 第 ${s.idx} 章${s.title ? `《${s.title}》` : ""}：${s.summary.trim()}`)
    .join("\n");
}

function renderChapterPatterns(
  patterns: ResolvedConstraints["chapterPatterns"] | undefined,
): string {
  if (!patterns || patterns.length === 0) return "";
  return patterns
    .map(
      (p) =>
        `- [${p.cardName} · ${p.name}] 拍点流：${p.beatFlow.join(" → ")}\n  说明：${p.guidance}`,
    )
    .join("\n");
}

/** 章纲阶段：需要"看得到全局"，所以带全部未回收线索、卷纲、滚动摘要和前文结尾。 */
export function assembleOutlineContext(
  state: StoryState,
  brief: string,
  budget = DEFAULT_TOKEN_BUDGET,
  intent: ChapterIntent = { mode: "auto", constraintIds: [] },
): Assembled {
  const volumeSection = renderVolumeContext(state.volumeOutline, state.nextIdx);
  const summarySection = renderRecentSummaries(state.recentSummaries, 8);
  const patternSection = renderChapterPatterns(state.chapterPatterns);

  const sections: Sec[] = [
    {
      name: "作品设定",
      content: renderProjectBrief(state.project),
    },
    ...(volumeSection
      ? [{ name: "当前卷纲（阶段 2 已确认骨架）", content: volumeSection }]
      : []),
    ...(patternSection
      ? [{ name: "结构卡章型模板（按需选用一种节奏骨架）", content: patternSection, optional: true }]
      : []),
    {
      name: "项目约束（法条，见 constraints.json）",
      content:
        renderConstraints(state.constraints) +
        "\n\n【使用纪律】代价只能取自某条约束已定义的「违约代价」。\n" +
        "禁止发明新的惩罚项，也禁止把没被违反的那条约束的惩罚挪用过来" +
        "（例如违反了规则 A，却套用规则 B 的惩罚条款）。",
    },
    {
      name: state.styleProfile
        ? `风格卡（${state.styleProfile.primary.meta.name} v${state.styleProfile.primary.version}，仅用于判断节奏）`
        : "风格样本（仅用于判断节奏与语感）",
      content: state.styleProfile
        ? renderStyleCardPrompt(state.styleProfile, [], 1)
        : state.project.style_sample
          ? clip(state.project.style_sample, 1500)
          : "（作者未提供样本，按网文通用节奏处理：短段落、强钩子、多对话。）",
      optional: true,
    },
    { name: "人物档案", content: renderCharacters(state.characters) },
    { name: "未回收线索", content: renderThreads(state.openThreads, state.nextIdx) },
    ...(summarySection
      ? [{ name: "前文摘要（近章滚动回顾，防中程断片）", content: summarySection }]
      : []),
    {
      name: "近期情境（可能已过期，仅供连续性参考）",
      content: renderMemories(state.memories, state.nextIdx),
      optional: true,
    },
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
        INTENT_TEXT[intent.mode],
        intent.mode === "must" && intent.constraintIds.length > 0
          ? `必须违反的约束：${intent.constraintIds.join("、")}`
          : "",
        "",
        "【obligations 填写要求】本章要遵守或违反哪些约束，逐条写进 obligations。" +
          "过渡章、人物深化章、第四面墙互动章可以是空数组——但要在 assumptions 里说明为什么本章不推进任何约束。",
      ]
        .filter(Boolean)
        .join("\n"),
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
  const volumeSection = renderVolumeContext(state.volumeOutline, state.nextIdx);
  const summarySection = renderRecentSummaries(state.recentSummaries, 5);

  const sections: Sec[] = [
    {
      name: "作品设定",
      content: renderProjectBrief(state.project),
    },
    ...(volumeSection
      ? [{ name: "当前卷纲（仅定位走向，不剧透后续章）", content: volumeSection, optional: true }]
      : []),
    {
      name: "项目约束（含代价梯度，违反即重写）",
      content: renderConstraints(state.constraints),
    },
    {
      name: state.styleProfile
        ? `风格卡（${state.styleProfile.primary.meta.name} v${state.styleProfile.primary.version}${state.styleProfile.secondary ? ` + ${state.styleProfile.secondary.meta.name}` : ""}，按场景动态挂载）`
        : "风格样本（模仿其句长与对话密度，不要抄内容）",
      content: state.styleProfile
        ? renderStyleCardPrompt(state.styleProfile, outline.sceneTypes ?? [], 2)
        : state.project.style_sample
          ? clip(state.project.style_sample, 2000)
          : "（作者未提供样本，按网文通用语感：短句为主、对话驱动。）",
      optional: true,
    },
    { name: "人物档案（注意每个人的「不知道」）", content: renderCharacters(state.characters) },
    ...(summarySection
      ? [{ name: "前文摘要（近章回顾，仅供衔接）", content: summarySection, optional: true }]
      : []),
    {
      name: "近期情境（环境事实，可能已过期）",
      content: renderMemories(state.memories, state.nextIdx),
      optional: true,
    },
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
