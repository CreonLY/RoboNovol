import type { SlopRulePack } from "./schema";

/**
 * 内置中文小说 De-Slop 基线规则包（零外网依赖，永不失效的兜底基线）。
 *
 * 按模型家族拆分：
 *   - generic  ：跨模型通用的中文网文油腻套语与僵硬句式
 *   - deepseek ：DeepSeek 在冷叙/悬疑小说里的高频结构指纹
 *   - claude   ：Claude 中文写作的破折号与欧化定语指纹
 *   - gpt      ：GPT 系列的高频修辞套语指纹
 */

export type BuiltinFeedSpec = {
  id: string;
  name: string;
  pack: SlopRulePack;
};

export const BUILTIN_SLOP_FEEDS: BuiltinFeedSpec[] = [
  {
    id: "builtin-fiction-generic",
    name: "内置 · 通用中文小说去 AI 味基线",
    pack: {
      schemaVersion: 1,
      name: "通用中文小说去 AI 味基线",
      modelFamily: "generic",
      domain: "fiction",
      description: "覆盖常见中文小说油腻套语、通用痛苦模板与高频对称句式",
      lexical: [
        { phrase: "一抹难以察觉", weight: 3, note: "高频 AI 情绪套语" },
        { phrase: "一丝不易察觉", weight: 3, note: "高频 AI 情绪套语" },
        { phrase: "眼底闪过一丝", weight: 3, note: "高频眼神描写模板" },
        { phrase: "嘴角勾起", weight: 3, note: "网文油腻高频词" },
        { phrase: "空气仿佛凝固", weight: 3, note: "廉价氛围模板" },
        { phrase: "喉结滚动", weight: 2, note: "高频紧张模板" },
        { phrase: "指节发白", weight: 2, note: "通用痛苦模板" },
        { phrase: "喉咙发腥", weight: 2, note: "通用痛苦模板" },
        { phrase: "倒吸一口凉气", weight: 3, note: "陈旧震惊模板" },
        { phrase: "瞳孔骤缩", weight: 2, note: "高频震惊模板" },
        { phrase: "瞳孔一缩", weight: 2, note: "高频震惊模板" },
        { phrase: "某种说不清的", weight: 3, note: "抽象模糊词，应改写为具体感官" },
        { phrase: "仿佛整个世界都安静了", weight: 3, note: "翻译腔氛围套话" },
        { phrase: "声音低得几乎听不见", weight: 2, note: "高频低语模板" },
        { phrase: "不禁", weight: 1, note: "高频弱副词" },
      ],
      patterns: [
        {
          id: "not-a-but-b",
          name: "「不是…而是…」高频对称句",
          pattern: "不是[^，。！？\\n]{2,18}[，,]?而是",
          flags: "g",
          maxPerChapter: 1,
          weight: 2,
          note: "单章偶用 1 次正常，≥2 次即为明显 AI 对称腔",
        },
        {
          id: "no-x-just-y",
          name: "「没有…，只是…」高频句式",
          pattern: "没有[^，。！？\\n]{1,10}[，,]只是",
          flags: "g",
          maxPerChapter: 1,
          weight: 2,
          note: "高频克制感套路，连续出现显得机械",
        },
        {
          id: "like-metaphor-spam",
          name: "「像…一样/似的」廉价明喻堆砌",
          pattern: "像[^，。！？\\n]{2,14}(?:一样|似的)",
          flags: "g",
          maxPerChapter: 2,
          weight: 2,
          note: "明喻过多会稀释白描质感，建议改为直接动作或物象",
        },
      ],
    },
  },
  {
    id: "builtin-fiction-deepseek",
    name: "内置 · DeepSeek 小说指纹过滤",
    pack: {
      schemaVersion: 1,
      name: "DeepSeek 小说指纹过滤",
      modelFamily: "deepseek",
      domain: "fiction",
      description: "专治 DeepSeek 在冷峻/悬疑文风下高频出现的比喻、副词与短句套路",
      lexical: [
        { phrase: "浸了水的旧", weight: 3, note: "DS 极高频潮湿比喻模板" },
        { phrase: "沉甸甸地压", weight: 2, note: "DS 高频压迫感套语" },
        { phrase: "顺着脊背爬", weight: 3, note: "DS 高频寒意描写模板" },
        { phrase: "极轻地", weight: 2, note: "DS 高频克制副词" },
        { phrase: "一寸寸", weight: 2, note: "DS 高频慢动作副词" },
        { phrase: "像一块石头", weight: 2, note: "DS 高频沉重比喻" },
        { phrase: "喉间滚过", weight: 2, note: "DS 高频声音描写模板" },
      ],
      patterns: [
        {
          id: "ds-some-kind-of",
          name: "「某种…的」抽象概括",
          pattern: "某种[^，。！？\\n]{1,10}的",
          flags: "g",
          maxPerChapter: 1,
          weight: 2,
          note: "抽象兜底词，改为可感物象",
        },
        {
          id: "ds-fangfu-spam",
          name: "「仿佛…」高频虚化",
          pattern: "仿佛[^，。！？\\n]{2,14}",
          flags: "g",
          maxPerChapter: 2,
          weight: 2,
          note: "一章超过 2 处「仿佛」会明显增加 AI 飘浮感",
        },
      ],
    },
  },
  {
    id: "builtin-fiction-claude",
    name: "内置 · Claude 中文小说指纹过滤",
    pack: {
      schemaVersion: 1,
      name: "Claude 中文小说指纹过滤",
      modelFamily: "claude",
      domain: "fiction",
      description: "专治 Claude 中文写作中高频双破折号插入语与欧化长定语",
      lexical: [
        { phrase: "深深吸了一口气", weight: 2, note: "Claude 高频动作过渡" },
        { phrase: "一股难以言喻", weight: 3, note: "翻译腔情绪概括" },
        { phrase: "恰到好处", weight: 2, note: "高频评价性副词" },
      ],
      patterns: [
        {
          id: "claude-emdash-pair",
          name: "双破折号插入语堆砌",
          pattern: "——[^——\\n]{2,30}——",
          flags: "g",
          maxPerChapter: 2,
          weight: 2,
          note: "中文小说高频使用双破折号插入语容易出翻译腔",
        },
        {
          id: "claude-in-a-way",
          name: "「以一种…的方式」欧化表达",
          pattern: "以一种[^，。！？\\n]{2,12}的方式",
          flags: "g",
          maxPerChapter: 0,
          weight: 3,
          note: "典型英译中句式",
        },
      ],
    },
  },
  {
    id: "builtin-fiction-gpt",
    name: "内置 · GPT 中文小说指纹过滤",
    pack: {
      schemaVersion: 1,
      name: "GPT 中文小说指纹过滤",
      modelFamily: "gpt",
      domain: "fiction",
      description: "专治 GPT 系列高频递进套句与评价性拔高词",
      lexical: [
        { phrase: "宛如", weight: 2, note: "GPT 高频书面比喻词" },
        { phrase: "令人惊叹", weight: 3, note: "AI 评价性空话" },
        { phrase: "心中暗道", weight: 2, note: "旧式心理提示套语" },
        { phrase: "这一刻", weight: 1, note: "高频抒情起手" },
      ],
      patterns: [
        {
          id: "gpt-not-only-but-also",
          name: "「不仅…更…」高频递进",
          pattern: "不仅[^，。！？\\n]{2,16}[，,]更",
          flags: "g",
          maxPerChapter: 1,
          weight: 2,
          note: "公文式递进，叙事中过多显得说教",
        },
      ],
    },
  },
];
