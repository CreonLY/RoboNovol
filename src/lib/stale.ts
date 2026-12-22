import { getDb, newId, nowIso, withTransaction } from "./db";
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

/**
 * 全量同步一章的依赖（事务内先删后插）。
 *
 * 为什么不能只做 INSERT ON CONFLICT DO NOTHING：
 *   作者在 Stage 3 审批编辑章纲时可能删掉某个出场角色或线索；如果不先清空旧依赖，
 *   幽灵引用会永久残留在 chapter_refs 里，导致后续误标 stale。
 */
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

  return withTransaction(() => {
    db.prepare("DELETE FROM chapter_refs WHERE project_id = ? AND chapter_id = ?").run(
      projectId,
      chapterId,
    );

    const stmt = db.prepare(
      `INSERT INTO chapter_refs (id, project_id, chapter_id, ref_type, ref_key, created_at)
       VALUES (?, ?, ?, ?, ?, ?)
       ON CONFLICT(project_id, chapter_id, ref_type, ref_key) DO NOTHING`,
    );

    const dedup = new Set<string>();
    let added = 0;
    for (const [type, key] of rows) {
      if (!key) continue;
      const sig = `${type}:${key}`;
      if (dedup.has(sig)) continue;
      dedup.add(sig);
      stmt.run(newId("ref"), projectId, chapterId, type, key, ts);
      added += 1;
    }
    return added;
  });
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

/** 记录"这一章的契约是按 constraints.json 的哪个版本定的"。 */
export function stampManifestVersion(chapterId: string, version: number): void {
  getDb()
    .prepare("UPDATE chapters SET manifest_version = ? WHERE id = ?")
    .run(version, chapterId);
}

/**
 * 世界规则升版后的传播。
 *
 * constraints.json 是一份整体文件，没有"单条约束的版本号"，所以只能粗粒度判断：
 * 文件版本变了 + 本章引用过任意约束 → 标 stale。
 *
 * 为什么不做逐条 diff：那需要在文件里为每条约束维护版本，成本和收益不成正比。
 * 作者的应对成本很低——看一眼 stale 原因，确认或重写。
 */
export function propagateManifestChange(projectId: string, currentVersion: number): number {
  const r = getDb()
    .prepare(
      `UPDATE chapters
       SET stale = 1,
           stale_reason = CASE WHEN stale = 1 THEN stale_reason ELSE ? END,
           updated_at = ?
       WHERE project_id = ?
         AND manifest_version < ?
         AND id IN (SELECT chapter_id FROM chapter_refs WHERE project_id = ? AND ref_type = 'constraint')`,
    )
    .run(`世界规则更新到 v${currentVersion}（本章按更早版本生成）`, nowIso(), projectId, currentVersion, projectId);
  return Number(r.changes);
}

/** 人工确认"我知道不一致了"，清掉标记，并把本章对齐到当前规则版本。 */
export function clearStale(chapterId: string, manifestVersion?: number): boolean {
  const r = getDb()
    .prepare(
      `UPDATE chapters
       SET stale = 0, stale_reason = '',
           manifest_version = CASE WHEN ? IS NULL THEN manifest_version ELSE ? END,
           updated_at = ?
       WHERE id = ?`,
    )
    .run(manifestVersion ?? null, manifestVersion ?? null, nowIso(), chapterId);
  return Number(r.changes) > 0;
}
