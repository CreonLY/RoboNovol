import fs from "node:fs";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";

/**
 * 存储层：单文件 SQLite。
 *
 * 为什么不用 Postgres / Prisma：
 *   单机 MVP 的并发量是 1 个用户、1 个写进程，SQLite 的 WAL 模式完全够用，
 *   而零运维、零迁移工具、库文件可直接备份，对个人开发者的性价比最高。
 *   升级路径：把本文件替换成 Prisma/Kysely 适配层即可，SQL 本身是标准 SQL。
 */

const SCHEMA = `
-- 键值配置：模型网关地址、密钥、温度等运行期参数
CREATE TABLE IF NOT EXISTS settings (
  key        TEXT PRIMARY KEY,
  value      TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

-- 作品：一次创作对应一条（MVP 里固定只有一条，但表结构预留多作品）
CREATE TABLE IF NOT EXISTS projects (
  id           TEXT PRIMARY KEY,
  title        TEXT NOT NULL,
  premise      TEXT NOT NULL DEFAULT '',
  style_sample TEXT NOT NULL DEFAULT '',
  genre        TEXT NOT NULL DEFAULT '',
  created_at   TEXT NOT NULL,
  updated_at   TEXT NOT NULL
);

-- 人物卡 = 状态机的“状态”。knows / doesnt_know 是可校验的信息边界。
CREATE TABLE IF NOT EXISTS characters (
  id           TEXT PRIMARY KEY,
  project_id   TEXT NOT NULL,
  name         TEXT NOT NULL,
  role         TEXT NOT NULL DEFAULT 'supporting',
  goal         TEXT NOT NULL DEFAULT '',
  knows        TEXT NOT NULL DEFAULT '[]',
  doesnt_know  TEXT NOT NULL DEFAULT '[]',
  constraints  TEXT NOT NULL DEFAULT '[]',
  state        TEXT NOT NULL DEFAULT '{}',
  last_seen_chapter INTEGER,
  updated_at   TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_characters_project ON characters(project_id);

-- 线索表：明线 / 支线 / 伏笔。status + 计划回收章 → 逾期告警是纯 SQL。
CREATE TABLE IF NOT EXISTS threads (
  id                 TEXT PRIMARY KEY,
  project_id         TEXT NOT NULL,
  type               TEXT NOT NULL DEFAULT 'foreshadow',
  title              TEXT NOT NULL,
  detail             TEXT NOT NULL DEFAULT '',
  planted_chapter    INTEGER,
  planned_payoff_ch  INTEGER,
  actual_payoff_ch   INTEGER,
  status             TEXT NOT NULL DEFAULT 'open',
  updated_at         TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_threads_project ON threads(project_id, status);

-- 章节：章纲（JSON）与正文（TEXT）。status 就是审批门禁。
CREATE TABLE IF NOT EXISTS chapters (
  id          TEXT PRIMARY KEY,
  project_id  TEXT NOT NULL,
  idx         INTEGER NOT NULL,
  title       TEXT NOT NULL DEFAULT '',
  outline     TEXT NOT NULL DEFAULT '{}',
  content     TEXT NOT NULL DEFAULT '',
  summary     TEXT NOT NULL DEFAULT '',
  word_count  INTEGER NOT NULL DEFAULT 0,
  status      TEXT NOT NULL DEFAULT 'draft',
  contract_version INTEGER NOT NULL DEFAULT 0,
  stale       INTEGER NOT NULL DEFAULT 0,
  stale_reason TEXT NOT NULL DEFAULT '',
  manifest_version INTEGER NOT NULL DEFAULT 0,
  version     INTEGER NOT NULL DEFAULT 1,
  created_at  TEXT NOT NULL,
  updated_at  TEXT NOT NULL
);
CREATE UNIQUE INDEX IF NOT EXISTS idx_chapters_project_idx ON chapters(project_id, idx);

-- 章节依赖：这一章引用了谁 / 哪条线索 / 哪条约束。
-- 改这些对象时靠它反向查出"哪些章受影响"（stale 传播）。
CREATE TABLE IF NOT EXISTS chapter_refs (
  id         TEXT PRIMARY KEY,
  project_id TEXT NOT NULL,
  chapter_id TEXT NOT NULL,
  ref_type   TEXT NOT NULL,   -- character | thread | constraint
  ref_key    TEXT NOT NULL,
  created_at TEXT NOT NULL
);
CREATE UNIQUE INDEX IF NOT EXISTS idx_chapter_refs_uniq
  ON chapter_refs(project_id, chapter_id, ref_type, ref_key);
CREATE INDEX IF NOT EXISTS idx_chapter_refs_lookup
  ON chapter_refs(project_id, ref_type, ref_key);

-- 情境记忆：不属于角色自身、但需要在最近几章里"接得上"的事实。
-- 与 characters.state 的分界线：角色离开后依然成立的事实 → 放这里。
CREATE TABLE IF NOT EXISTS memory_items (
  id                 TEXT PRIMARY KEY,
  project_id         TEXT NOT NULL,
  scope              TEXT NOT NULL DEFAULT 'scene',
  subject            TEXT NOT NULL DEFAULT '',
  kind               TEXT NOT NULL DEFAULT 'fact',
  text               TEXT NOT NULL,
  first_chapter      INTEGER NOT NULL,
  last_chapter       INTEGER NOT NULL,
  hits               INTEGER NOT NULL DEFAULT 1,
  status             TEXT NOT NULL DEFAULT 'active',
  promoted_thread_id TEXT,
  updated_at         TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_memory_project ON memory_items(project_id, status, last_chapter);

-- 人工改动的审计：谁在什么时候把什么从什么改成了什么。
-- 系统自己能重跑，人改的东西重跑不回来——所以人改必须有账。
CREATE TABLE IF NOT EXISTS state_edits (
  id          TEXT PRIMARY KEY,
  project_id  TEXT NOT NULL,
  target_type TEXT NOT NULL,   -- character | thread | memory
  target_id   TEXT NOT NULL,
  action      TEXT NOT NULL,   -- update-character | delete-thread | promote-memory | discard-memory
  before      TEXT NOT NULL DEFAULT '{}',
  after       TEXT NOT NULL DEFAULT '{}',
  created_at  TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_state_edits_project ON state_edits(project_id, created_at);

-- Run = 一次任务实例（类比一个数据库事务上下文）
CREATE TABLE IF NOT EXISTS runs (
  id          TEXT PRIMARY KEY,
  project_id  TEXT NOT NULL,
  kind        TEXT NOT NULL,
  status      TEXT NOT NULL DEFAULT 'running',
  input       TEXT NOT NULL DEFAULT '{}',
  output      TEXT NOT NULL DEFAULT '{}',
  error       TEXT,
  lease_until TEXT,
  created_at  TEXT NOT NULL,
  updated_at  TEXT NOT NULL
);

-- Step = Run 内的一个节点。落盘后支持断点续跑与回放。
CREATE TABLE IF NOT EXISTS steps (
  id          TEXT PRIMARY KEY,
  run_id      TEXT NOT NULL,
  seq         INTEGER NOT NULL,
  name        TEXT NOT NULL,
  status      TEXT NOT NULL DEFAULT 'running',
  input       TEXT NOT NULL DEFAULT '{}',
  output      TEXT NOT NULL DEFAULT '{}',
  error       TEXT,
  started_at  TEXT NOT NULL,
  finished_at TEXT
);
CREATE INDEX IF NOT EXISTS idx_steps_run ON steps(run_id, seq);

-- 调用账本：每一次模型调用都记账，这是成本可观测与故障定位的地基
CREATE TABLE IF NOT EXISTS llm_calls (
  id                TEXT PRIMARY KEY,
  run_id            TEXT,
  step_id           TEXT,
  base_url          TEXT NOT NULL DEFAULT '',
  model             TEXT NOT NULL DEFAULT '',
  prompt_tokens     INTEGER NOT NULL DEFAULT 0,
  completion_tokens INTEGER NOT NULL DEFAULT 0,
  latency_ms        INTEGER NOT NULL DEFAULT 0,
  attempts          INTEGER NOT NULL DEFAULT 1,
  status            TEXT NOT NULL DEFAULT 'ok',
  error             TEXT,
  created_at        TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_llm_calls_run ON llm_calls(run_id);

-- 风格卡 / 结构卡：双写（cards/ 文件 + SQLite 索引）。
-- serial_number 是实例 UUID，version 由作者手动指定，(kind, card_id, version) 唯一。
CREATE TABLE IF NOT EXISTS cards (
  serial_number TEXT PRIMARY KEY,
  kind          TEXT NOT NULL,          -- style | structure
  card_id       TEXT NOT NULL,
  version       TEXT NOT NULL,
  name          TEXT NOT NULL,
  author        TEXT NOT NULL DEFAULT 'local',
  origin        TEXT NOT NULL DEFAULT 'imported',
  file_path     TEXT NOT NULL,
  payload       TEXT NOT NULL,
  created_at    TEXT NOT NULL,
  updated_at    TEXT NOT NULL
);
CREATE UNIQUE INDEX IF NOT EXISTS idx_cards_kind_id_ver
  ON cards(kind, card_id, version);
CREATE INDEX IF NOT EXISTS idx_cards_kind ON cards(kind, updated_at);

-- 项目挂卡绑定：项目按 serial_number 锁版本引用卡片，升级需显式切换。
CREATE TABLE IF NOT EXISTS project_cards (
  id            TEXT PRIMARY KEY,
  project_id    TEXT NOT NULL,
  card_serial   TEXT NOT NULL,
  kind          TEXT NOT NULL,          -- style | structure
  slot          TEXT NOT NULL DEFAULT 'primary', -- primary | secondary
  weight        REAL NOT NULL DEFAULT 1.0,
  enabled       INTEGER NOT NULL DEFAULT 1,
  updated_at    TEXT NOT NULL
);
CREATE UNIQUE INDEX IF NOT EXISTS idx_project_cards_slot
  ON project_cards(project_id, kind, slot);
CREATE INDEX IF NOT EXISTS idx_project_cards_project
  ON project_cards(project_id, kind, enabled);

-- De-Slop（去 AI 味）外部/内置规则源订阅表（类比 WAF 规则源）
CREATE TABLE IF NOT EXISTS slop_feeds (
  id              TEXT PRIMARY KEY,
  name            TEXT NOT NULL,
  url             TEXT NOT NULL DEFAULT '',
  format          TEXT NOT NULL DEFAULT 'json-pack', -- json-pack | markdown-list
  model_family    TEXT NOT NULL DEFAULT 'generic',
  domain          TEXT NOT NULL DEFAULT 'fiction',
  is_builtin      INTEGER NOT NULL DEFAULT 0,
  enabled         INTEGER NOT NULL DEFAULT 1,
  etag            TEXT NOT NULL DEFAULT '',
  last_fetched_at TEXT,
  last_status     TEXT NOT NULL DEFAULT 'idle',      -- idle | ok | not-modified | error
  last_error      TEXT,
  created_at      TEXT NOT NULL,
  updated_at      TEXT NOT NULL
);

-- De-Slop 规则包时间戳版本快照表：远端失效时永远优雅回退到最新有效历史版本
CREATE TABLE IF NOT EXISTS slop_rule_versions (
  id           TEXT PRIMARY KEY,
  feed_id      TEXT NOT NULL,
  version_ts   TEXT NOT NULL,
  content_hash TEXT NOT NULL,
  payload      TEXT NOT NULL,
  is_active    INTEGER NOT NULL DEFAULT 1,
  created_at   TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_slop_versions_feed
  ON slop_rule_versions(feed_id, version_ts DESC);
`;

declare global {
  // eslint-disable-next-line no-var
  var __novelHelperDb: DatabaseSync | undefined;
}

export function getDb(): DatabaseSync {
  if (globalThis.__novelHelperDb) return globalThis.__novelHelperDb;

  const dataDir =
    process.env.NOVELHELPER_DATA_DIR ?? path.join(process.cwd(), "data");
  fs.mkdirSync(dataDir, { recursive: true });

  const db = new DatabaseSync(path.join(dataDir, "novel.db"));
  db.exec("PRAGMA journal_mode = WAL");
  db.exec("PRAGMA foreign_keys = ON");
  db.exec(SCHEMA);

  // 轻量迁移：CREATE TABLE IF NOT EXISTS 不会给已有库补列，这里补。
  // 只加列、不删列、不改类型——破坏性变更走显式迁移脚本。
  ensureColumn(db, "characters", "last_seen_chapter", "INTEGER");
  ensureColumn(db, "chapters", "summary", "TEXT NOT NULL DEFAULT ''");
  ensureColumn(db, "chapters", "contract_version", "INTEGER NOT NULL DEFAULT 0");
  ensureColumn(db, "chapters", "stale", "INTEGER NOT NULL DEFAULT 0");
  ensureColumn(db, "chapters", "stale_reason", "TEXT NOT NULL DEFAULT ''");
  ensureColumn(db, "chapters", "manifest_version", "INTEGER NOT NULL DEFAULT 0");
  ensureColumn(db, "chapters", "version", "INTEGER NOT NULL DEFAULT 1");
  ensureColumn(db, "runs", "lease_until", "TEXT");
  // 阶段 1/2：Story Bible 与卷纲
  ensureColumn(db, "projects", "theme", "TEXT NOT NULL DEFAULT ''");
  ensureColumn(db, "projects", "reading_experience", "TEXT NOT NULL DEFAULT ''");
  ensureColumn(db, "projects", "highlights", "TEXT NOT NULL DEFAULT '[]'");
  ensureColumn(db, "projects", "bible_status", "TEXT NOT NULL DEFAULT 'empty'");
  // 访谈中的工作副本：每轮对话都要落盘，否则关掉页面角色草案就丢了
  ensureColumn(db, "projects", "bible_draft", "TEXT NOT NULL DEFAULT '{}'");
  ensureColumn(db, "projects", "bible_chat", "TEXT NOT NULL DEFAULT '[]'");
  ensureColumn(db, "projects", "volume_outline", "TEXT NOT NULL DEFAULT '{}'");
  ensureColumn(db, "projects", "volume_status", "TEXT NOT NULL DEFAULT 'empty'");
  ensureColumn(db, "projects", "manifest_path", "TEXT NOT NULL DEFAULT ''");

  globalThis.__novelHelperDb = db;
  return db;
}

function ensureColumn(db: DatabaseSync, table: string, column: string, ddl: string): void {
  const cols = db.prepare(`PRAGMA table_info(${table})`).all() as { name: string }[];
  if (cols.some((c) => c.name === column)) return;
  db.exec(`ALTER TABLE ${table} ADD COLUMN ${column} ${ddl}`);
}

export function nowIso(): string {
  return new Date().toISOString();
}

let txDepth = 0;

/**
 * 同步事务包裹（支持嵌套 savepoint）。
 *
 * SQLite 是单写进程，但没有事务时多表写回（线索 + 人物 + 情境记忆）可能中途失败，
 * 留下"半写入"脏状态。用 IMMEDIATE 锁提前拿写锁，避免并发写时中途升级锁死锁。
 */
export function withTransaction<T>(fn: () => T): T {
  const db = getDb();
  const depth = txDepth;
  const sp = `sp_${depth}`;
  if (depth === 0) {
    db.exec("BEGIN IMMEDIATE");
  } else {
    db.exec(`SAVEPOINT ${sp}`);
  }
  txDepth += 1;
  try {
    const result = fn();
    txDepth -= 1;
    if (depth === 0) {
      db.exec("COMMIT");
    } else {
      db.exec(`RELEASE SAVEPOINT ${sp}`);
    }
    return result;
  } catch (err) {
    txDepth -= 1;
    try {
      if (depth === 0) {
        db.exec("ROLLBACK");
      } else {
        db.exec(`ROLLBACK TO SAVEPOINT ${sp}`);
        db.exec(`RELEASE SAVEPOINT ${sp}`);
      }
    } catch {
      // 回滚失败时不掩盖原错误
    }
    throw err;
  }
}

/**
 * 关闭连接并清掉缓存。仅供测试/CLI 使用——
 * 常驻的 Next 进程不需要也不应该调它。
 * Windows 上不关连接就删不掉库文件（文件锁），eval 的临时库会残留。
 */
export function closeDb(): void {
  const db = globalThis.__novelHelperDb;
  if (!db) return;
  try {
    db.close();
  } catch {
    // 已经关了
  }
  globalThis.__novelHelperDb = undefined;
}

export function newId(prefix: string): string {
  return `${prefix}_${crypto.randomUUID().replace(/-/g, "").slice(0, 16)}`;
}

export function getSetting(key: string): string | null {
  const row = getDb()
    .prepare("SELECT value FROM settings WHERE key = ?")
    .get(key) as { value: string } | undefined;
  return row?.value ?? null;
}

export function setSetting(key: string, value: string): void {
  getDb()
    .prepare(
      `INSERT INTO settings (key, value, updated_at) VALUES (?, ?, ?)
       ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at`,
    )
    .run(key, value, nowIso());
}

export type ProjectRow = {
  id: string;
  title: string;
  premise: string;
  style_sample: string;
  genre: string;
  theme: string;
  reading_experience: string;
  highlights: string;
  bible_status: string;
  bible_draft: string;
  bible_chat?: string;
  volume_outline: string;
  volume_status: string;
  manifest_path: string;
  created_at: string;
  updated_at: string;
};

export type CharacterRow = {
  id: string;
  project_id: string;
  name: string;
  role: string;
  goal: string;
  knows: string;
  doesnt_know: string;
  constraints: string;
  state: string;
  last_seen_chapter: number | null;
  updated_at: string;
};

export type ThreadRow = {
  id: string;
  project_id: string;
  type: string;
  title: string;
  detail: string;
  planted_chapter: number | null;
  planned_payoff_ch: number | null;
  actual_payoff_ch: number | null;
  status: string;
  updated_at: string;
};

export type StateEditRow = {
  id: string;
  project_id: string;
  target_type: string;
  target_id: string;
  action: string;
  before: string;
  after: string;
  created_at: string;
};

export type MemoryItemRow = {
  id: string;
  project_id: string;
  scope: string;
  subject: string;
  kind: string;
  text: string;
  first_chapter: number;
  last_chapter: number;
  hits: number;
  status: string;
  promoted_thread_id: string | null;
  updated_at: string;
};

export type ChapterRow = {
  id: string;
  project_id: string;
  idx: number;
  title: string;
  outline: string;
  content: string;
  summary: string;
  word_count: number;
  status: string;
  contract_version: number;
  stale: number;
  stale_reason: string;
  manifest_version: number;
  version: number;
  created_at: string;
  updated_at: string;
};

export type CardRow = {
  serial_number: string;
  kind: "style" | "structure";
  card_id: string;
  version: string;
  name: string;
  author: string;
  origin: string;
  file_path: string;
  payload: string;
  created_at: string;
  updated_at: string;
};

export type ProjectCardRow = {
  id: string;
  project_id: string;
  card_serial: string;
  kind: "style" | "structure";
  slot: "primary" | "secondary";
  weight: number;
  enabled: number;
  updated_at: string;
};

export type SlopFeedRow = {
  id: string;
  name: string;
  url: string;
  format: "json-pack" | "markdown-list";
  model_family: string;
  domain: "fiction" | "general";
  is_builtin: number;
  enabled: number;
  etag: string;
  last_fetched_at: string | null;
  last_status: string;
  last_error: string | null;
  created_at: string;
  updated_at: string;
};

export type SlopRuleVersionRow = {
  id: string;
  feed_id: string;
  version_ts: string;
  content_hash: string;
  payload: string;
  is_active: number;
  created_at: string;
};

const ACTIVE_PROJECT_KEY = "workbench.activeProjectId";

export function getOrCreateDefaultProject(): ProjectRow {
  const db = getDb();
  const activeId = getSetting(ACTIVE_PROJECT_KEY);
  if (activeId) {
    const active = db
      .prepare("SELECT * FROM projects WHERE id = ?")
      .get(activeId) as ProjectRow | undefined;
    if (active) return active;
  }

  const found = db
    .prepare("SELECT * FROM projects ORDER BY created_at ASC LIMIT 1")
    .get() as ProjectRow | undefined;
  if (found) return found;

  const id = "p_default";
  const ts = nowIso();
  db.prepare(
    `INSERT INTO projects (id, title, premise, style_sample, genre, manifest_path, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, '', ?, ?)`,
  ).run(id, "未命名作品", "", "", "", ts, ts);

  return db.prepare("SELECT * FROM projects WHERE id = ?").get(id) as ProjectRow;
}

export function setActiveProject(projectId: string): ProjectRow {
  const db = getDb();
  const found = db
    .prepare("SELECT * FROM projects WHERE id = ?")
    .get(projectId) as ProjectRow | undefined;
  if (!found) throw new Error(`项目不存在：${projectId}`);
  setSetting(ACTIVE_PROJECT_KEY, found.id);
  return found;
}

export function createProject(args: {
  title: string;
  genre?: string;
  premise?: string;
  manifestPath?: string;
}): ProjectRow {
  const db = getDb();
  const id = newId("p");
  const ts = nowIso();
  db.prepare(
    `INSERT INTO projects
      (id, title, premise, style_sample, genre, manifest_path, created_at, updated_at)
     VALUES (?, ?, ?, '', ?, ?, ?, ?)`,
  ).run(
    id,
    args.title.trim() || "未命名作品",
    args.premise?.trim() ?? "",
    args.genre?.trim() ?? "",
    args.manifestPath?.trim() ?? "",
    ts,
    ts,
  );
  setSetting(ACTIVE_PROJECT_KEY, id);
  return db.prepare("SELECT * FROM projects WHERE id = ?").get(id) as ProjectRow;
}

export function listProjects(): ProjectRow[] {
  return getDb()
    .prepare("SELECT * FROM projects ORDER BY created_at ASC")
    .all() as ProjectRow[];
}

export function updateProject(
  id: string,
  patch: Partial<Pick<ProjectRow, "title" | "premise" | "style_sample" | "genre">>,
): void {
  const current = getDb()
    .prepare("SELECT * FROM projects WHERE id = ?")
    .get(id) as ProjectRow | undefined;
  if (!current) return;

  getDb()
    .prepare(
      `UPDATE projects SET title = ?, premise = ?, style_sample = ?, genre = ?, updated_at = ?
       WHERE id = ?`,
    )
    .run(
      patch.title ?? current.title,
      patch.premise ?? current.premise,
      patch.style_sample ?? current.style_sample,
      patch.genre ?? current.genre,
      nowIso(),
      id,
    );
}
