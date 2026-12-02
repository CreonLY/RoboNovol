import {
  getDb,
  getOrCreateDefaultProject,
  type CharacterRow,
  type MemoryItemRow,
  type ThreadRow,
} from "@/lib/db";
import { loadManifest } from "@/lib/project/manifest";
import { propagateManifestChange } from "@/lib/stale";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

/**
 * 世界状态的只读投影。
 *
 * 规则（见 design.md §13）：
 *   1. 可追溯：面板上每个值都来自某张表的某个字段，不做二次创作。
 *   2. 不发明：绝不在这里调用模型生成"世界状态摘要"。
 *   3. 可计算：活跃度、逾期、年龄等派生值一律在后端算好，UI 只负责画。
 */

type CastFreshness = "active" | "cooling" | "absent";

function parseJson<T>(raw: string, fallback: T): T {
  try {
    return JSON.parse(raw) as T;
  } catch {
    return fallback;
  }
}

export async function GET() {
  const db = getDb();
  const project = getOrCreateDefaultProject();

  // 世界规则升版 → 主动标脏（幂等）
  propagateManifestChange(project.id, loadManifest().version);

  const currentChapter =
    (db
      .prepare("SELECT MAX(idx) AS m FROM chapters WHERE project_id = ?")
      .get(project.id) as { m: number | null } | undefined)?.m ?? 0;

  const characters = db
    .prepare("SELECT * FROM characters WHERE project_id = ? ORDER BY last_seen_chapter DESC, name")
    .all(project.id) as CharacterRow[];

  const threads = db
    .prepare("SELECT * FROM threads WHERE project_id = ? ORDER BY status, planted_chapter, title")
    .all(project.id) as ThreadRow[];

  const memories = db
    .prepare(
      `SELECT * FROM memory_items WHERE project_id = ? AND status = 'active'
       ORDER BY last_chapter DESC, subject`,
    )
    .all(project.id) as MemoryItemRow[];

  const recentEdits = db
    .prepare(
      `SELECT action, target_type, created_at FROM state_edits
       WHERE project_id = ? ORDER BY created_at DESC LIMIT 8`,
    )
    .all(project.id) as { action: string; target_type: string; created_at: string }[];

  const staleChapters = db
    .prepare(
      `SELECT id, idx, title, stale_reason, contract_version FROM chapters
       WHERE project_id = ? AND stale = 1 ORDER BY idx`,
    )
    .all(project.id) as {
    id: string;
    idx: number;
    title: string;
    stale_reason: string;
    contract_version: number;
  }[];

  return Response.json({
    currentChapter,
    characters: characters.map((c) => {
      const last = c.last_seen_chapter;
      const freshness: CastFreshness =
        last === null ? "absent" : currentChapter - last <= 2 ? "active" : "cooling";
      return {
        id: c.id,
        name: c.name,
        role: c.role,
        goal: c.goal,
        state: parseJson<Record<string, unknown>>(c.state, {}),
        knows: parseJson<string[]>(c.knows, []),
        lastSeenChapter: last,
        freshness,
      };
    }),
    threads: threads.map((t) => ({
      id: t.id,
      title: t.title,
      status: t.status,
      plantedChapter: t.planted_chapter,
      plannedPayoffChapter: t.planned_payoff_ch,
      actualPayoffChapter: t.actual_payoff_ch,
      overdue:
        (t.status === "open" || t.status === "active") &&
        t.planned_payoff_ch !== null &&
        currentChapter > t.planned_payoff_ch,
      detail: t.detail,
    })),
    memories: memories.map((m) => ({
      id: m.id,
      subject: m.subject,
      text: m.text,
      firstChapter: m.first_chapter,
      lastChapter: m.last_chapter,
      age: Math.max(0, currentChapter - m.last_chapter),
      hits: m.hits,
      // 升格候选：被提到过至少两次，且跨越至少两章。
      // 只做标记，不自动建线索——自动升格会生产垃圾线索（真实踩过）。
      candidate: m.hits >= 2 && m.last_chapter > m.first_chapter,
    })),
    recentEdits,
    staleChapters,
  });
}
