import {
  getDb,
  getOrCreateDefaultProject,
  type MemoryItemRow,
  type ThreadRow,
} from "../db";
import { loadManifest, manifestPath } from "../project/manifest";
import fs from "node:fs";

/**
 * MCP 的数据层：全是**只读**查询。
 *
 * 为什么单独一层：MCP Server 是"对外出口"，它不该知道 route handler、SSE、事件协议这些内部细节。
 * 这一层只回答"这本书现在是什么样"，与 HTTP 层完全解耦。
 *
 * 为什么没有写工具：外部 Agent 的写入无法与作者的编辑协调（冲突、审计、stale 传播），
 * 在做出完整的写入协议之前，只读是唯一安全的选择。
 */

const MAX_K = 20;

function clip(text: string, n: number): string {
  return text.length <= n ? text : `${text.slice(0, n)}…`;
}

function parseJson<T>(raw: string, fallback: T): T {
  try {
    return JSON.parse(raw) as T;
  } catch {
    return fallback;
  }
}

export type CharacterCard = {
  name: string;
  role: string;
  goal: string;
  state: Record<string, unknown>;
  knows: string[];
  doesntKnow: string[];
  constraints: string[];
  lastSeenChapter: number | null;
};

export function getCharacter(name: string): CharacterCard | null {
  const project = getOrCreateDefaultProject();
  const row = getDb()
    .prepare("SELECT * FROM characters WHERE project_id = ? AND name = ?")
    .get(project.id, name) as
    | {
        name: string;
        role: string;
        goal: string;
        state: string;
        knows: string;
        doesnt_know: string;
        constraints: string;
        last_seen_chapter: number | null;
      }
    | undefined;
  if (!row) return null;

  return {
    name: row.name,
    role: row.role,
    goal: row.goal,
    state: parseJson<Record<string, unknown>>(row.state, {}),
    knows: parseJson<string[]>(row.knows, []),
    doesntKnow: parseJson<string[]>(row.doesnt_know, []),
    constraints: parseJson<string[]>(row.constraints, []),
    lastSeenChapter: row.last_seen_chapter,
  };
}

export type ThreadView = {
  title: string;
  status: string;
  type: string;
  plantedChapter: number | null;
  plannedPayoffChapter: number | null;
  actualPayoffChapter: number | null;
  overdue: boolean;
  detail: string;
};

export function listOpenThreads(): { currentChapter: number; threads: ThreadView[] } {
  const db = getDb();
  const project = getOrCreateDefaultProject();
  const currentChapter =
    (db
      .prepare("SELECT MAX(idx) AS m FROM chapters WHERE project_id = ?")
      .get(project.id) as { m: number | null } | undefined)?.m ?? 0;

  const rows = db
    .prepare(
      `SELECT * FROM threads WHERE project_id = ? AND status IN ('open','active','dormant')
       ORDER BY planted_chapter, title`,
    )
    .all(project.id) as ThreadRow[];

  return {
    currentChapter,
    threads: rows.map((t) => ({
      title: t.title,
      status: t.status,
      type: t.type,
      plantedChapter: t.planted_chapter,
      plannedPayoffChapter: t.planned_payoff_ch,
      actualPayoffChapter: t.actual_payoff_ch,
      overdue:
        t.planned_payoff_ch !== null && currentChapter > t.planned_payoff_ch,
      detail: t.detail,
    })),
  };
}

export type LoreHit =
  | { kind: "character"; name: string; text: string }
  | { kind: "thread"; title: string; status: string; text: string }
  | { kind: "memory"; subject: string; text: string };

/**
 * 设定检索。
 *
 * 现在是**关键词子串匹配**，不是向量检索——诚实标注在 description 里。
 * 理由：这本书的设定量（几十个角色、几十条线索）远没到需要 embedding 的程度，
 * 子串匹配零依赖、可解释、结果稳定。等设定超过几百条再上向量。
 */
export function searchLore(query: string, k = 5): LoreHit[] {
  const db = getDb();
  const project = getOrCreateDefaultProject();
  const q = query.trim();
  if (!q) return [];
  const like = `%${q}%`;
  const limit = Math.min(MAX_K, Math.max(1, k));

  const hits: LoreHit[] = [];

  const chars = db
    .prepare(
      `SELECT name, goal, state, knows FROM characters
       WHERE project_id = ? AND (name LIKE ? OR goal LIKE ? OR state LIKE ? OR knows LIKE ?)
       LIMIT ?`,
    )
    .all(project.id, like, like, like, like, limit) as {
    name: string;
    goal: string;
    state: string;
    knows: string;
  }[];
  for (const c of chars) {
    hits.push({
      kind: "character",
      name: c.name,
      text: clip(`${c.goal}｜${c.state}`, 300),
    });
  }

  const threads = db
    .prepare(
      `SELECT title, status, detail FROM threads
       WHERE project_id = ? AND (title LIKE ? OR detail LIKE ?) LIMIT ?`,
    )
    .all(project.id, like, like, limit) as { title: string; status: string; detail: string }[];
  for (const t of threads) {
    hits.push({ kind: "thread", title: t.title, status: t.status, text: clip(t.detail, 300) });
  }

  const mems = db
    .prepare(
      `SELECT subject, text FROM memory_items
       WHERE project_id = ? AND status = 'active' AND (subject LIKE ? OR text LIKE ?) LIMIT ?`,
    )
    .all(project.id, like, like, limit) as { subject: string; text: string }[];
  for (const m of mems) {
    hits.push({ kind: "memory", subject: m.subject, text: clip(m.text, 300) });
  }

  return hits.slice(0, limit * 2);
}

export type HistoryHit = {
  idx: number;
  title: string;
  wordCount: number;
  summary: string;
  snippet: string;
};

export function searchHistory(query: string, k = 3): HistoryHit[] {
  const db = getDb();
  const project = getOrCreateDefaultProject();
  const q = query.trim();
  if (!q) return [];
  const like = `%${q}%`;
  const limit = Math.min(MAX_K, Math.max(1, k));

  const rows = db
    .prepare(
      `SELECT idx, title, word_count, summary, content FROM chapters
       WHERE project_id = ? AND (content LIKE ? OR summary LIKE ? OR title LIKE ?)
       ORDER BY idx DESC LIMIT ?`,
    )
    .all(project.id, like, like, like, limit) as {
    idx: number;
    title: string;
    word_count: number;
    summary: string;
    content: string;
  }[];

  return rows.map((r) => {
    const at = r.content.indexOf(q);
    const start = Math.max(0, at - 60);
    return {
      idx: r.idx,
      title: r.title,
      wordCount: r.word_count,
      summary: r.summary,
      snippet: clip(r.content.slice(start, start + 160).replace(/\s+/g, " "), 200),
    };
  });
}

export function getSceneMemory(subject?: string): {
  items: { subject: string; text: string; lastChapter: number; hits: number }[];
} {
  const db = getDb();
  const project = getOrCreateDefaultProject();
  const currentChapter =
    (db
      .prepare("SELECT MAX(idx) AS m FROM chapters WHERE project_id = ?")
      .get(project.id) as { m: number | null } | undefined)?.m ?? 0;

  const rows = (
    subject
      ? db
          .prepare(
            `SELECT * FROM memory_items WHERE project_id = ? AND status = 'active' AND subject LIKE ?
             ORDER BY last_chapter DESC LIMIT 20`,
          )
          .all(project.id, `%${subject}%`)
      : db
          .prepare(
            `SELECT * FROM memory_items WHERE project_id = ? AND status = 'active'
             ORDER BY last_chapter DESC LIMIT 20`,
          )
          .all(project.id)
  ) as MemoryItemRow[];

  return {
    items: rows.map((m) => ({
      subject: m.subject,
      text: m.text,
      lastChapter: m.last_chapter,
      hits: m.hits,
    })),
  };
}

/** constraints.json 原文（JSONC，带注释）——给外部工具当 Resource 读 */
export function readConstraintsRaw(): string {
  return fs.readFileSync(manifestPath(), "utf-8");
}

export function readConstraintsSummary(): {
  version: number;
  projectId: string;
  constraints: { id: string; name: string; scope: string; statement: string }[];
} {
  const m = loadManifest();
  return {
    version: m.version,
    projectId: m.projectId,
    constraints: m.constraints.map((c) => ({
      id: c.id,
      name: c.name,
      scope: c.scope,
      statement: c.statement,
    })),
  };
}
