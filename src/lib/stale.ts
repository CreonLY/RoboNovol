import { getDb, newId, nowIso } from "./db";
import { normalizeTitle, type ChapterOutline } from "./agent/schemas";

/**
 * 章节依赖与 stale 传播。
 *
 * 一句话：**改一个对象，要知道哪些章被它影响。**
 * 这是 design.md §3.2「变更传播 = 缓存失效」的最小实现：
 *   - 章节在契约落定时登记它引用了谁（chapter_refs）
 *   - 对象被改时反查引用，把相关章节标 stale
 *   - 不自动重写：标记只是"提醒"，动作由人决定
 */

export type RefType = "character" | "thread" | "constraint";

/** 记录一章的依赖。可重复调用（唯一索引保证幂等）。 */
export function recordChapterRefs(
  projectId: string,
  chapterId: string,
  outline: ChapterOutline,
): number {
  const db = getDb();
  const ts = nowIso();
  const rows: [RefType, string][] = [];

  for (const name of outline.characters) rows.push(["character", name]);
  for (const c of outline.newCharacters) rows.push(["character", c.name]);
  for (const t of outline.threadsToPayoff) rows.push(["thread", normalizeTitle(t)]);
  for (const t of outline.threadsToPlant) rows.push(["thread", normalizeTitle(t)]);
  for (const o of outline.obligations) rows.push(["constraint", o.constraintId]);

  const stmt = db.prepare(
    `INSERT INTO chapter_refs (id, project_id, chapter_id, ref_type, ref_key, created_at)
     VALUES (?, ?, ?, ?, ?, ?)
     ON CONFLICT(project_id, chapter_id, ref_type, ref_key) DO NOTHING`,
  );

  let added = 0;
  for (const [type, key] of rows) {
    if (!key) continue;
    stmt.run(newId("ref"), projectId, chapterId, type, key, ts);
    added += 1;
  }
  return added;
}

/**
 * 把这些引用对应的章节标为 stale。
 * 已经 stale 的不重复覆盖原因（保留第一次触发它的原因，更好追溯）。
 */
export function markStaleByRef(args: {
  projectId: string;
  refType: RefType;
  refKey: string;
  reason: string;
}): number {
  const db = getDb();
  const key = args.refType === "thread" ? normalizeTitle(args.refKey) : args.refKey;

  const chapters = db
    .prepare(
      `SELECT DISTINCT chapter_id FROM chapter_refs
       WHERE project_id = ? AND ref_type = ? AND ref_key = ?`,
    )
    .all(args.projectId, args.refType, key) as { chapter_id: string }[];

  const ts = nowIso();
  let marked = 0;
  for (const row of chapters) {
    const r = db
      .prepare(
        `UPDATE chapters
         SET stale = 1,
             stale_reason = CASE WHEN stale = 1 THEN stale_reason ELSE ? END,
             updated_at = ?
         WHERE id = ?`,
      )
      .run(args.reason, ts, row.chapter_id);
    marked += Number(r.changes);
  }
  return marked;
}

/** 人工确认"我知道不一致了"，清掉标记。 */
export function clearStale(chapterId: string): boolean {
  const r = getDb()
    .prepare("UPDATE chapters SET stale = 0, stale_reason = '', updated_at = ? WHERE id = ?")
    .run(nowIso(), chapterId);
  return Number(r.changes) > 0;
}
