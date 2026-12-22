/**
 * 示例范本播种脚本：《铁鸦号：边境佣兵》（明快星际雇佣兵 + 1~9 级战舰装备升级）。
 *
 * 用法：
 *   node scripts/seed-demo.mjs           # 写入/覆盖《铁鸦号》作品设定、卷纲、人物与线索（保留 settings 密钥）
 *   node scripts/seed-demo.mjs --clean   # 同时清空旧章节/旧角色/旧线索/旧 runs，但绝对保留 settings API Key 与规则源
 *   node scripts/seed-demo.mjs --reset   # 仅删除本脚本写入的示例人物与线索
 */

import { DatabaseSync } from "node:sqlite";
import fs from "node:fs";
import path from "node:path";

const reset = process.argv.includes("--reset");
const clean = process.argv.includes("--clean");
const dataDir = process.env.NOVELHELPER_DATA_DIR ?? path.join(process.cwd(), "data");
fs.mkdirSync(dataDir, { recursive: true });

const db = new DatabaseSync(path.join(dataDir, "novel.db"));
db.exec("PRAGMA journal_mode = WAL");

// 兜底建表（与 src/lib/db.ts 保持一致）
db.exec(`
CREATE TABLE IF NOT EXISTS projects (
  id TEXT PRIMARY KEY, title TEXT NOT NULL, premise TEXT NOT NULL DEFAULT '',
  style_sample TEXT NOT NULL DEFAULT '', genre TEXT NOT NULL DEFAULT '',
  theme TEXT NOT NULL DEFAULT '', reading_experience TEXT NOT NULL DEFAULT '',
  highlights TEXT NOT NULL DEFAULT '[]', bible_status TEXT NOT NULL DEFAULT 'empty',
  bible_draft TEXT NOT NULL DEFAULT '{}', volume_outline TEXT NOT NULL DEFAULT '{}',
  volume_status TEXT NOT NULL DEFAULT 'empty',
  created_at TEXT NOT NULL, updated_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS characters (
  id TEXT PRIMARY KEY, project_id TEXT NOT NULL, name TEXT NOT NULL,
  role TEXT NOT NULL DEFAULT 'supporting', goal TEXT NOT NULL DEFAULT '',
  knows TEXT NOT NULL DEFAULT '[]', doesnt_know TEXT NOT NULL DEFAULT '[]',
  constraints TEXT NOT NULL DEFAULT '[]', state TEXT NOT NULL DEFAULT '{}',
  last_seen_chapter INTEGER, updated_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS threads (
  id TEXT PRIMARY KEY, project_id TEXT NOT NULL,
  type TEXT NOT NULL DEFAULT 'foreshadow', title TEXT NOT NULL,
  detail TEXT NOT NULL DEFAULT '', planted_chapter INTEGER,
  planned_payoff_ch INTEGER, actual_payoff_ch INTEGER,
  status TEXT NOT NULL DEFAULT 'open', updated_at TEXT NOT NULL
);
`);

let projectId = "p_default";
try {
  const row = db.prepare("SELECT id FROM projects ORDER BY created_at ASC LIMIT 1").get();
  if (row?.id) projectId = row.id;
} catch {
  // use p_default
}

const now = new Date().toISOString();
const CHARACTER_IDS = ["c_luran", "c_max", "c_suli", "c_buck"];
const THREAD_IDS = ["t_crate", "t_reactor", "t_badge"];

if (reset) {
  db.prepare(`DELETE FROM characters WHERE id IN (${CHARACTER_IDS.map(() => "?").join(",")})`).run(
    ...CHARACTER_IDS,
  );
  db.prepare(`DELETE FROM threads WHERE id IN (${THREAD_IDS.map(() => "?").join(",")})`).run(
    ...THREAD_IDS,
  );
  console.log("已清除《铁鸦号：边境佣兵》示例人物与线索（规则文件见 projects/starmerc/constraints.json）。");
  process.exit(0);
}

if (clean) {
  // 清空旧故事数据，但严禁触碰 settings（API Key）、cards、slop_feeds、slop_rule_versions
  for (const table of [
    "chapters",
    "chapter_refs",
    "characters",
    "threads",
    "memory_items",
    "state_edits",
    "runs",
    "steps",
  ]) {
    try {
      db.exec(`DELETE FROM ${table}`);
    } catch {
      // 表尚未创建时忽略
    }
  }
}

const projectData = {
  title: "铁鸦号：边境佣兵",
  genre: "明快星际科幻 · 太空雇佣兵 · 战舰升级",
  premise:
    "在星联与自由星域交界的碎石航道上，独立佣兵船长陆燃驾驶一艘改装潜力极大的轻型护卫舰「铁鸦号」，接取护航、打捞与赏金委托。" +
    "全星域舰载装备统一实行 1~9 级（T1~T9）分级制，核心五大模块为主炮、护盾、引擎、反应堆、雷达。" +
    "任何子系统等级不得超过反应堆等级+1，单次升级不可跨级，战时反应堆严禁连续超频过 120%——每次违规都会带来立竿见影的硬件烧毁或降级代价。",
  theme: "小船靠脑子、算账与硬核改装在星海谋生；每一分战力提升都有明码标价的星币与工程代价。",
  readingExperience: "明快爽利、对话带机锋与轻喜剧感、太空战术动作干脆、装备升级反馈清晰直观。",
  styleSample: [
    "警报灯把舰桥照得像个廉价迪厅。陆燃把半杯冷咖啡卡进杯托，敲了敲抖得发麻的火控台：“老麦，你确定这门三手货不会先炸了我们自己？”",
    "通讯屏里，大副麦克斯正把扳手咬在嘴里拧冷却阀，含糊回道：“放心船长，它只是 T2 级轨道炮，顶多烧掉主线保险丝——顺便一提，左侧护盾只剩百分之十二了。”",
    "“那就是说还能挨一下。”陆燃一推节流阀，铁鸦号擦着碎冰带侧滚半圈，舷窗外三发红色脉冲光束贴着装甲掠过，在旧漆面上烫出一道焦黑的新疤。“全舰抓稳，今天这单尾款不结清，谁也别想下班！”",
  ].join("\n\n"),
  highlights: [
    "铁鸦号以 T2 破船在碎冰带关盾漂移，智取 T4 武装的黑鲨团毒牙号",
    "碎石港黑市捡漏 T3 反应堆与 T3 主炮，首次解锁全舰 T3 火力网",
    "破解军用加密货箱真相，在赏金、公会信誉与旧帝国遗迹之间做出抉择",
  ],
  volumeOutline: {
    totalChapters: 20,
    arcs: [
      {
        title: "第一卷·碎石港起航（T2→T4 改装）",
        goal: "完成苏璃的碎冰带高危护航单，攒够星币与配件把铁鸦号反应堆与核心模块稳步升到 T3~T4，正面击退黑鲨团围堵",
        keyEvents: [
          "碎石港酒馆接下三倍定金的神秘护航单",
          "碎冰带初遇红胡子巴克伏击，靠地形极限突围",
          "黑市淘换反应堆芯，面临是否违规越级改装的诱惑",
          "空间站交货反转，三号货箱军规封条暴露",
        ],
        opensThreads: ["军用加密货箱", "打折的 T4 反应堆芯"],
        estimatedChapters: 10,
      },
      {
        title: "第二卷·旧帝国跃迁航标（T4→T6 争霸）",
        goal: "顺着加密坐标深入无人星区，在星联军情处与自由佣兵团多方夹击下升级 T5~T6 舰装并抢占先机",
        keyEvents: [
          "老麦亮出旧舰队身份，协助破解军规加密",
          "无人星区废船墓地大打捞，主炮与护盾进阶",
          "多方舰队混战，铁鸦号凭借机动与升级火力突围",
        ],
        opensThreads: ["老麦的旧舰队勋章"],
        estimatedChapters: 10,
      },
    ],
    notes: "节奏明快，每 2~3 章要有一次清晰的星币结算或 T1~T9 装备数值变动，便于直观验证状态抽取与契约校验。",
  },
};

const existingProj = db.prepare("SELECT id FROM projects WHERE id = ?").get(projectId);
if (existingProj) {
  db.prepare(
    `UPDATE projects
     SET title = ?, genre = ?, premise = ?, style_sample = ?, theme = ?, reading_experience = ?,
         highlights = ?, bible_status = 'confirmed', volume_outline = ?, volume_status = 'confirmed',
         updated_at = ?
     WHERE id = ?`,
  ).run(
    projectData.title,
    projectData.genre,
    projectData.premise,
    projectData.styleSample,
    projectData.theme,
    projectData.readingExperience,
    JSON.stringify(projectData.highlights),
    JSON.stringify(projectData.volumeOutline),
    now,
    projectId,
  );
} else {
  db.prepare(
    `INSERT INTO projects
      (id, title, genre, premise, style_sample, theme, reading_experience, highlights, bible_status, bible_draft, volume_outline, volume_status, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'confirmed', '{}', ?, 'confirmed', ?, ?)`,
  ).run(
    projectId,
    projectData.title,
    projectData.genre,
    projectData.premise,
    projectData.styleSample,
    projectData.theme,
    projectData.readingExperience,
    JSON.stringify(projectData.highlights),
    JSON.stringify(projectData.volumeOutline),
    now,
    now,
  );
}

const characters = [
  {
    id: "c_luran",
    name: "陆燃",
    role: "主角 · 铁鸦号船长",
    goal: "攒够星币把铁鸦号逐步升级到 T5 以上，在自由星域站稳脚跟并安全交付本单护航任务",
    knows: [
      "铁鸦号当前反应堆为 T2，按安全上限各子系统最高只能装到 T3",
      "自由星域黑市经常流通打折的拆机件，但强行越级安装会烧毁主电网",
      "雇主苏璃给的护航定金比市场价高出整整三倍",
    ],
    doesnt_know: [
      "三号货箱里装的是 T9 旧帝国跃迁核心坐标",
      "黑鲨团背后真正的买家是星联军情处的叛逃上校",
      "老麦曾是星联第七舰队的首席轮机长",
    ],
    constraints: [
      "说话利落带冷幽默，极度爱惜星币与自己的破船",
      "绝不在明知必亏的情况下硬拼，优先用机动与地形占便宜",
      "看重佣兵公会信誉，接了单就要保底交付",
    ],
    state: {
      星币余额: "12000 CR",
      反应堆: "T2",
      主炮: "T2（双联轨道炮）",
      护盾: "T2（偏导力场）",
      引擎: "T3（矢量离子推进）",
      雷达: "T1（老式被动扫描）",
      公会信誉: "B级（良好）",
    },
  },
  {
    id: "c_max",
    name: "麦克斯",
    role: "配角 · 大副兼首席技师（老麦）",
    goal: "保住铁鸦号不散架，阻止陆燃搞出危险的越级土法改装",
    knows: [
      "铁鸦号龙骨底盘最高可承受 T7 级舰装改造",
      "反应堆超频超过 120% 必然触发磁约束失稳并永久损耗主炮或引擎 1 级",
      "自己认得出星联正规军规的货箱封条编号",
    ],
    doesnt_know: [
      "三号货箱内部具体装的 T9 坐标内容",
      "苏璃在商团背后的真实派系",
    ],
    constraints: [
      "嘴上天天抱怨要辞职，真到险境比谁都护船",
      "对机械参数有强迫症，绝不虚报装备等级",
    ],
    state: {
      随身工具: "T3 等离子焊枪",
      机舱备件: "标准维修套件 x2",
      咖啡存量: "告急",
    },
  },
  {
    id: "c_suli",
    name: "苏璃",
    role: "配角 · 神秘委托人",
    goal: "借独立小船的隐蔽性，把三号货箱安全送抵中立星港「蓝鲸站」",
    knows: [
      "三号货箱内含 T9 旧帝国跃迁核心坐标",
      "黑鲨海盗团已经在碎冰带布下拦截网",
    ],
    doesnt_know: [
      "老麦一眼就能认出军规封条的军队制式",
      "陆燃正盘算着拿定金去黑市升级反应堆",
    ],
    constraints: [
      "谈生意大方干脆，但绝不主动透露货箱真实内容",
      "危机时刻冷静果断，能精准报出星图航道",
    ],
    state: {
      身份伪装: "翡翠航运押运官",
      尾款承诺: "36000 CR",
    },
  },
  {
    id: "c_buck",
    name: "红胡子巴克",
    role: "对手 · 黑鲨佣兵团小队长",
    goal: "在碎冰带截下铁鸦号的三号货箱，向幕后买家领赏",
    knows: [
      "这批货值半座空间站",
      "铁鸦号目前只是一艘 T2~T3 混装的廉价护卫舰",
    ],
    doesnt_know: [
      "陆燃敢在密集碎冰区主动关盾贴岩飞行",
      "铁鸦号引擎已经升到了 T3 矢量推进",
    ],
    constraints: [
      "迷信火力压制，喜欢在公共频道喊话劝降顺便炫耀炮火等级",
    ],
    state: {
      座舰: "毒牙号重型护卫舰",
      反应堆: "T3",
      主炮: "T4（重型脉冲激光）",
      护盾: "T3",
    },
  },
];

db.prepare(`DELETE FROM characters WHERE id IN (${CHARACTER_IDS.map(() => "?").join(",")})`).run(
  ...CHARACTER_IDS,
);
const insertCharacter = db.prepare(
  `INSERT INTO characters (id, project_id, name, role, goal, knows, doesnt_know, constraints, state, last_seen_chapter, updated_at)
   VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, ?)`,
);
for (const c of characters) {
  insertCharacter.run(
    c.id,
    projectId,
    c.name,
    c.role,
    c.goal,
    JSON.stringify(c.knows),
    JSON.stringify(c.doesnt_know),
    JSON.stringify(c.constraints),
    JSON.stringify(c.state),
    now,
  );
}

const threads = [
  {
    id: "t_crate",
    type: "main",
    title: "军用加密货箱",
    detail: "苏璃高价委托押运的三号货箱，外表印着民用商标，封条却是星联军规制式",
    planted_chapter: 1,
    planned_payoff_ch: 6,
  },
  {
    id: "t_reactor",
    type: "sub",
    title: "打折的 T4 反应堆芯",
    detail: "碎石港废船场流出一颗八成新的 T4 拆机反应堆芯，按铁鸦号现状直接装会触发跨级越界风险",
    planted_chapter: 1,
    planned_payoff_ch: 4,
  },
  {
    id: "t_badge",
    type: "foreshadow",
    title: "老麦的旧舰队勋章",
    detail: "工具箱底压着一枚星联第七舰队首席轮机长徽章，老麦从不提它",
    planted_chapter: 1,
    planned_payoff_ch: 8,
  },
];

db.prepare(`DELETE FROM threads WHERE id IN (${THREAD_IDS.map(() => "?").join(",")})`).run(
  ...THREAD_IDS,
);
const insertThread = db.prepare(
  `INSERT INTO threads (id, project_id, type, title, detail, planted_chapter, planned_payoff_ch, actual_payoff_ch, status, updated_at)
   VALUES (?, ?, ?, ?, ?, ?, ?, NULL, 'open', ?)`,
);
for (const t of threads) {
  insertThread.run(
    t.id,
    projectId,
    t.type,
    t.title,
    t.detail,
    t.planted_chapter,
    t.planned_payoff_ch,
    now,
  );
}

console.log(`已播种范本：《${projectData.title}》（project=${projectId}）`);
console.log("人物：" + characters.map((c) => c.name).join("、"));
console.log("线索：" + threads.map((t) => t.title).join("、"));
console.log("世界规则：projects/starmerc/constraints.json（含 T1~T9 装备升级与超频约束）");
