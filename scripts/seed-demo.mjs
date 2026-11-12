/**
 * 冒烟测试用的示例数据种子。
 *
 * 为什么需要这个脚本：
 *   人物卡目前只有表结构、没有录入 UI。不塞数据的话，「人物档案」整段是空的，
 *   模型会自己发明角色——那样测出来的不是系统能力，是模型的即兴发挥。
 *
 * 用法：
 *   node scripts/seed-demo.mjs          # 写入示例人物与线索
 *   node scripts/seed-demo.mjs --reset  # 只删除示例数据
 *
 * 表的权威定义在 src/lib/db.ts；这里只做 IF NOT EXISTS 的兜底，
 * 保证在应用尚未启动过的情况下也能直接播种。
 */

import { DatabaseSync } from "node:sqlite";
import fs from "node:fs";
import path from "node:path";

const reset = process.argv.includes("--reset");
const dataDir = path.join(process.cwd(), "data");
fs.mkdirSync(dataDir, { recursive: true });

const db = new DatabaseSync(path.join(dataDir, "novel.db"));
db.exec("PRAGMA journal_mode = WAL");

db.exec(`
CREATE TABLE IF NOT EXISTS characters (
  id TEXT PRIMARY KEY, project_id TEXT NOT NULL, name TEXT NOT NULL,
  role TEXT NOT NULL DEFAULT 'supporting', goal TEXT NOT NULL DEFAULT '',
  knows TEXT NOT NULL DEFAULT '[]', doesnt_know TEXT NOT NULL DEFAULT '[]',
  constraints TEXT NOT NULL DEFAULT '[]', state TEXT NOT NULL DEFAULT '{}',
  updated_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS threads (
  id TEXT PRIMARY KEY, project_id TEXT NOT NULL,
  type TEXT NOT NULL DEFAULT 'foreshadow', title TEXT NOT NULL,
  detail TEXT NOT NULL DEFAULT '', planted_chapter INTEGER,
  planned_payoff_ch INTEGER, actual_payoff_ch INTEGER,
  status TEXT NOT NULL DEFAULT 'open', updated_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS world_rules (
  id TEXT PRIMARY KEY, project_id TEXT NOT NULL, name TEXT NOT NULL,
  statement TEXT NOT NULL, baseline_cost TEXT NOT NULL DEFAULT '',
  violation_cost TEXT NOT NULL DEFAULT '', escalation TEXT NOT NULL DEFAULT '',
  sort INTEGER NOT NULL DEFAULT 0, updated_at TEXT NOT NULL
);
`);

// 项目 id 以应用实际创建的为准
let projectId = "p_default";
try {
  const row = db.prepare("SELECT id FROM projects LIMIT 1").get();
  if (row?.id) projectId = row.id;
} catch {
  // projects 表还不存在，等应用首次启动时创建；此处用约定的默认 id
}

const now = new Date().toISOString();
const CHARACTER_IDS = ["c_shenyan", "c_laozhou", "c_peijiu"];
const THREAD_IDS = ["t_key", "t_river"];
const RULE_IDS = ["r_vows", "r_limit"];

db.prepare(`DELETE FROM characters WHERE id IN (${CHARACTER_IDS.map(() => "?").join(",")})`)
  .run(...CHARACTER_IDS);
db.prepare(`DELETE FROM threads WHERE id IN (${THREAD_IDS.map(() => "?").join(",")})`)
  .run(...THREAD_IDS);
db.prepare(`DELETE FROM world_rules WHERE id IN (${RULE_IDS.map(() => "?").join(",")})`)
  .run(...RULE_IDS);

if (reset) {
  console.log("已清除示例人物、线索与世界规则。");
  process.exit(0);
}

const characters = [
  {
    id: "c_shenyan",
    name: "沈砚",
    role: "主角",
    goal: "查清妹妹之死与半枚铜钥匙的来历，同时保住自己的神智不散",
    knows: [
      "妹妹沈禾十年前溺于城西河，尸身始终未寻回",
      "止响三戒：不问死者是谁、不看死前最后一刻、不替死者说未说完的话",
      "司命司有封河的权力，且封河不需要向外解释",
    ],
    doesnt_know: [
      "司命司当夜为何封河",
      "半枚铜钥匙能打开什么",
      "自己已经止响过太多次、记忆污染到了什么程度",
    ],
    constraints: [
      "不用止响之术伤人",
      "不主动违三戒，除非当场危及性命",
      "对活人比对死人冷淡，话少",
      "睡觉必须把手绑在床柱上",
    ],
    state: { 止响次数: 137, 记忆污染: "轻度，偶发错认他人面孔" },
  },
  {
    id: "c_laozhou",
    name: "老周",
    role: "配角",
    goal: "攒够给孙子治病的钱，平平安安不出事",
    knows: [
      "城里野尸的来路与行情",
      "司命司收尸的规矩与忌讳",
      "十年前城西河一夜淹死过不止一个人",
    ],
    doesnt_know: ["沈砚的妹妹是谁", "沈砚止响的真实代价"],
    constraints: ["见官差就怂", "不主动说自己知道的事，被逼才吐一句"],
    state: {},
  },
  {
    id: "c_peijiu",
    name: "裴九",
    role: "对手",
    goal: "把城西河的事压住，把沈砚收编或者清掉",
    knows: [
      "半枚铜钥匙的用途",
      "十年前封河的真相",
      "沈砚的止响次数已经超标，随时会疯",
    ],
    doesnt_know: ["沈砚已经在回响里听见了妹妹的声音"],
    constraints: ["不动手杀人，只走规矩", "说话永远留三分，不把话讲透"],
    state: {},
  },
];

const insertCharacter = db.prepare(
  `INSERT INTO characters (id, project_id, name, role, goal, knows, doesnt_know, constraints, state, updated_at)
   VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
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
    id: "t_key",
    type: "foreshadow",
    title: "半枚铜钥匙",
    detail: "河漂子指缝里攥着的东西，断口整齐，另一半不知在谁手上",
    planted_chapter: 1,
    planned_payoff_ch: 6,
  },
  {
    id: "t_river",
    type: "main",
    title: "十年前城西河封河",
    detail: "一夜之间死了不止一个人，司命司连夜封河，此后不许再提",
    planted_chapter: 1,
    planned_payoff_ch: 8,
  },
];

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

const rules = [
  {
    id: "r_vows",
    name: "止响三戒",
    statement:
      "一、不问死者是谁；二、不看死前最后一刻；三、不替死者说没说完的话。破一戒，回响便顺着话头爬进止响人的识海。",
    baseline_cost:
      "每止一次响，继承死者临死前最后三息的感觉（痛、冷、怕），持续一炷香后自行消退，不留痕迹。",
    violation_cost:
      "回响顺着话头爬进识海：基准代价不再消退，在识海里留下一个「别人的死」的碎片，此后每次止响都可能被它干扰，且不可逆。",
    escalation:
      "破戒级代价必须在「持续时间显著更长」或「出现不可逆后果」上至少一项严格大于基准，且读者能明确比较出来。只把基准代价复述一遍不算升级。",
    sort: 1,
  },
  {
    id: "r_limit",
    name: "止响之限",
    statement:
      "止响只能听、不能打。不能改变死者死因，也不能让已经散去的回响复原。",
    baseline_cost: "",
    violation_cost: "强行改变死因会导致回响反噬施术者，当场失聪半日。",
    escalation: "违反即当场失去一项感官，不做分级。",
    sort: 2,
  },
];

const insertRule = db.prepare(
  `INSERT INTO world_rules (id, project_id, name, statement, baseline_cost, violation_cost, escalation, sort, updated_at)
   VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
);
for (const r of rules) {
  insertRule.run(
    r.id,
    projectId,
    r.name,
    r.statement,
    r.baseline_cost,
    r.violation_cost,
    r.escalation,
    r.sort,
    now,
  );
}

console.log(
  `已写入：${characters.length} 个人物、${threads.length} 条线索、${rules.length} 条世界规则（project=${projectId}）`,
);
console.log("人物：" + characters.map((c) => c.name).join("、"));
console.log("线索：" + threads.map((t) => t.title).join("、"));
console.log("规则：" + rules.map((r) => r.name).join("、"));
console.log("\n撤销：node scripts/seed-demo.mjs --reset");
