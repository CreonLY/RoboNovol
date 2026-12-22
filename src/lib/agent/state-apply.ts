import { getDb, newId, nowIso, withTransaction, type CharacterRow, type ThreadRow } from "../db";
import { normalizeTitle, type ChapterExtract, type ChapterOutline } from "./schemas";

/**
 * 章末事实写回（Reflector 段）。
 *
 * 这一段是**纯确定性代码**：模型只提供候选事实，这里负责校验与落库。
 *
 * 校验哲学：**宁可漏记，不可多记**。
 *   - 名字对不上 → 丢弃（可能是模型编的角色）
 *   - 线索标题对不上且不是 plant → 丢弃
 *   - 一条记录写坏，不该拖垮整章
 *
 * 为什么不用 upsert 硬写：状态错误会一路传给后续章节，而且"长得像设定"，
 * 读者不会觉得是 bug，只会觉得作者前后矛盾。
 */

export type ApplyResult = {
  updatedCharacters: number;
  updatedThreads: number;
  plantedThreads: number;
  sceneFacts: number;
  expired: number;
  skipped: string[];
};

function parseJson<T>(raw: string, fallback: T): T {
  try {
    return JSON.parse(raw) as T;
  } catch {
    return fallback;
  }
}

export type ApplyThreadsResult = {
  planted: number;
  paid: number;
  skipped: number;
};

/**
 * 章纲 → 线索表。纯确定性、幂等写入（事务包裹）。
 *
 * 模型只在章纲里声明"我要埋什么、收什么"，真正的记账由代码完成。
 * 幂等保护：按归一化标题去重，防止续跑或重复触发时插出重复伏笔。
 */
export function applyOutlineThreads(
  projectId: string,
  idx: number,
  outline: Pick<ChapterOutline, "threadsToPlant" | "threadsToPayoff">,
): ApplyThreadsResult {
  return withTransaction(() => {
    const db = getDb();
    const ts = nowIso();

    const existing = db
      .prepare(`SELECT id, title, status FROM threads WHERE project_id = ?`)
      .all(projectId) as { id: string; title: string; status: string }[];

    const allByNorm = new Map(existing.map((t) => [normalizeTitle(t.title), t]));
    const openByNorm = new Map(
      existing
        .filter((t) => t.status === "open" || t.status === "active" || t.status === "dormant")
        .map((t) => [normalizeTitle(t.title), t.id]),
    );

    let planted = 0;
    let skipped = 0;
    for (const rawTitle of outline.threadsToPlant) {
      const t = rawTitle.trim();
      if (!t) continue;
      const norm = normalizeTitle(t);
      if (allByNorm.has(norm)) {
        skipped += 1;
        continue;
      }
      const id = newId("th");
      db.prepare(
        `INSERT INTO threads (id, project_id, type, title, detail, planted_chapter, planned_payoff_ch, actual_payoff_ch, status, updated_at)
         VALUES (?, ?, 'foreshadow', ?, ?, ?, NULL, NULL, 'open', ?)`,
      ).run(id, projectId, t, `第 ${idx} 章埋设`, idx, ts);
      allByNorm.set(norm, { id, title: t, status: "open" });
      openByNorm.set(norm, id);
      planted += 1;
    }

    let paid = 0;
    for (const raw of outline.threadsToPayoff) {
      const id = openByNorm.get(normalizeTitle(raw));
      if (!id) continue; // 匹配不到或已回收就静默跳过——宁可漏记，也不能写错状态
      db.prepare(
        `UPDATE threads SET status = 'paid', actual_payoff_ch = ?, updated_at = ? WHERE id = ?`,
      ).run(idx, ts, id);
      openByNorm.delete(normalizeTitle(raw));
      paid += 1;
    }

    return { planted, paid, skipped };
  });
}

export function applyChapterExtract(args: {
  projectId: string;
  idx: number;
  extract: ChapterExtract;
  /** 正文原文。用于校验"这个角色是否真的出现了"——模型会虚报出场。 */
  text: string;
  /** 情境记忆存活章数 */
  memoryTtl?: number;
}): ApplyResult {
  return withTransaction(() => {
    const db = getDb();
    const ts = nowIso();
    const skipped: string[] = [];

    const characters = db
      .prepare("SELECT * FROM characters WHERE project_id = ?")
      .all(args.projectId) as CharacterRow[];
    const byName = new Map(characters.map((c) => [c.name, c]));

    let updatedCharacters = 0;
    for (const change of args.extract.characterChanges) {
      const row = byName.get(change.name);
      if (!row) {
        skipped.push(`人物不存在：${change.name}`);
        continue;
      }

      // 确定性守卫：名字没出现在正文里，就不认这次"出场"。
      // 真实踩过：模型给一个全章没出现的配角记了 last_seen。
      // 代价是"通篇只用『他』指代"的角色会被漏记——按"宁可漏记"的原则接受。
      if (!args.text.includes(change.name)) {
        skipped.push(`正文未出现，已忽略：${change.name}`);
        continue;
      }

      const state = parseJson<Record<string, unknown>>(row.state, {});
      for (const { key, value } of change.stateDelta) {
        if (!key.trim()) continue;
        state[key.trim()] = value;
      }

      const knows = parseJson<string[]>(row.knows, []);
      for (const k of change.knowledgeGained) {
        const text = k.trim();
        if (text && !knows.includes(text)) knows.push(text);
      }

      db.prepare(
        `UPDATE characters SET goal = ?, knows = ?, state = ?, last_seen_chapter = ?, updated_at = ?
         WHERE id = ?`,
      ).run(
        change.goalChange.trim() || row.goal,
        JSON.stringify(knows),
        JSON.stringify(state),
        args.idx,
        ts,
        row.id,
      );
      updatedCharacters += 1;
    }

    const threads = db
      .prepare("SELECT * FROM threads WHERE project_id = ?")
      .all(args.projectId) as ThreadRow[];
    const byTitle = new Map(threads.map((t) => [normalizeTitle(t.title), t]));

    let updatedThreads = 0;
    let plantedThreads = 0;

    for (const change of args.extract.threadChanges) {
      const raw = change.threadTitle.trim();
      if (!raw) continue;
      const key = normalizeTitle(raw);

      if (change.action === "plant") {
        if (byTitle.has(key)) {
          skipped.push(`伏笔已存在，改用 advance：${raw}`);
          continue;
        }
        const newThreadId = newId("th");
        db.prepare(
          `INSERT INTO threads (id, project_id, type, title, detail, planted_chapter, planned_payoff_ch, actual_payoff_ch, status, updated_at)
           VALUES (?, ?, 'foreshadow', ?, ?, ?, NULL, NULL, 'open', ?)`,
        ).run(
          newThreadId,
          args.projectId,
          raw,
          change.note || `第 ${args.idx} 章埋设`,
          args.idx,
          ts,
        );
        byTitle.set(key, {
          id: newThreadId,
          project_id: args.projectId,
          type: "foreshadow",
          title: raw,
          detail: change.note || `第 ${args.idx} 章埋设`,
          planted_chapter: args.idx,
          planned_payoff_ch: null,
          actual_payoff_ch: null,
          status: "open",
          updated_at: ts,
        });
        plantedThreads += 1;
        continue;
      }

      const row = byTitle.get(key);
      if (!row) {
        skipped.push(`线索不存在：${raw}`);
        continue;
      }

      if (change.action === "payoff") {
        db.prepare(
          `UPDATE threads SET status = 'paid', actual_payoff_ch = ?, detail = ?, updated_at = ?
           WHERE id = ?`,
        ).run(args.idx, change.note || row.detail, ts, row.id);
      } else {
        // advance：推进但未结束。已经是 paid 的不会被退回成 active——已回收的线不该复活。
        db.prepare(
          `UPDATE threads SET status = CASE WHEN status = 'paid' THEN 'paid' ELSE 'active' END,
                             detail = ?, updated_at = ?
           WHERE id = ?`,
        ).run(change.note || row.detail, ts, row.id);
      }
      updatedThreads += 1;
    }

    // ── 情境记忆：写回 + 刷新 ────────────────────────────────────────────
    let sceneFacts = 0;
    for (const fact of args.extract.sceneFacts) {
      const subject = fact.subject.trim();
      const text = fact.text.trim();
      if (!subject || !text) continue;

      const existing = db
        .prepare(
          `SELECT id, hits FROM memory_items
           WHERE project_id = ? AND scope = 'scene' AND subject = ? AND text = ?`,
        )
        .get(args.projectId, subject, text) as { id: string; hits: number } | undefined;

      if (existing) {
        // 再次被提到 → 续命并计数，命中两次就够格当"候选线索"
        db.prepare(
          `UPDATE memory_items
           SET last_chapter = ?, hits = hits + 1, status = 'active', updated_at = ?
           WHERE id = ?`,
        ).run(args.idx, ts, existing.id);
      } else {
        db.prepare(
          `INSERT INTO memory_items
            (id, project_id, scope, subject, kind, text, first_chapter, last_chapter, hits, status, promoted_thread_id, updated_at)
           VALUES (?, ?, 'scene', ?, 'fact', ?, ?, ?, 1, 'active', NULL, ?)`,
        ).run(newId("mem"), args.projectId, subject, text, args.idx, args.idx, ts);
      }
      sceneFacts += 1;
    }

    // ── 过期清理：代码判定，不靠模型 ────────────────────────────────────
    const ttl = args.memoryTtl ?? 3;
    const expired = db
      .prepare(
        `UPDATE memory_items SET status = 'expired', updated_at = ?
         WHERE project_id = ? AND status = 'active' AND hits < 2 AND (? - last_chapter) > ?`,
      )
      .run(ts, args.projectId, args.idx, ttl).changes;

    return {
      updatedCharacters,
      updatedThreads,
      plantedThreads,
      sceneFacts,
      expired: Number(expired),
      skipped,
    };
  });
}
