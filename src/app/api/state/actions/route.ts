import { z } from "zod";
import {
  getDb,
  getOrCreateDefaultProject,
  newId,
  nowIso,
  type CharacterRow,
  type MemoryItemRow,
  type ThreadRow,
} from "@/lib/db";
import { recordEdit } from "@/lib/state-audit";
import { clearStale, markStaleByRef } from "@/lib/stale";
import { loadManifest } from "@/lib/project/manifest";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

/**
 * 世界状态的写入口。
 *
 * 读用 GET /api/state，写用 POST /api/state/actions —— 读模型与写命令分开，
 * 和 constraints.json 那条教训一致（别拿读模型当写命令提交）。
 *
 * 这里做的每一件事都是"人在纠正机器"：改人物状态、删幽灵线索、把反复出现的情境
 * 升格成正式线索。所以每条命令都必须显式、可审计，不做任何自动推断。
 */

const BodySchema = z.discriminatedUnion("action", [
  z.object({
    action: z.literal("update-character"),
    id: z.string().min(1),
    goal: z.string().max(400).optional(),
    knows: z.array(z.string().min(1).max(200)).max(200).optional(),
    state: z.record(z.string().min(1).max(40), z.string().max(300)).optional(),
  }),
  z.object({ action: z.literal("delete-thread"), id: z.string().min(1) }),
  z.object({
    action: z.literal("promote-memory"),
    id: z.string().min(1),
    /** 不填则用情境事实原文截断
     */
    title: z.string().min(2).max(20).optional(),
  }),
  z.object({ action: z.literal("discard-memory"), id: z.string().min(1) }),
  z.object({ action: z.literal("clear-stale"), chapterId: z.string().min(1) }),
]);

export async function POST(req: Request) {
  let raw: unknown;
  try {
    raw = await req.json();
  } catch {
    return Response.json({ error: "请求体不是合法 JSON" }, { status: 400 });
  }

  const parsed = BodySchema.safeParse(raw);
  if (!parsed.success) {
    return Response.json(
      {
        error: "命令校验失败",
        issues: parsed.error.issues.map((i) => `${i.path.join(".") || "(root)"}: ${i.message}`),
      },
      { status: 422 },
    );
  }

  const db = getDb();
  const project = getOrCreateDefaultProject();
  const ts = nowIso();
  const body = parsed.data;

  if (body.action === "update-character") {
    const row = db
      .prepare("SELECT * FROM characters WHERE id = ? AND project_id = ?")
      .get(body.id, project.id) as CharacterRow | undefined;
    if (!row) return Response.json({ error: "角色不存在" }, { status: 404 });

    db.prepare("UPDATE characters SET goal = ?, knows = ?, state = ?, updated_at = ? WHERE id = ?").run(
      body.goal ?? row.goal,
      JSON.stringify(body.knows ?? JSON.parse(row.knows)),
      JSON.stringify(body.state ?? JSON.parse(row.state)),
      ts,
      row.id,
    );

    recordEdit({
      projectId: project.id,
      targetType: "character",
      targetId: row.id,
      action: "update-character",
      before: { goal: row.goal, knows: JSON.parse(row.knows), state: JSON.parse(row.state) },
      after: {
        goal: body.goal ?? row.goal,
        knows: body.knows ?? JSON.parse(row.knows),
        state: body.state ?? JSON.parse(row.state),
      },
    });

    // 变更传播：引用过这个角色的章节标 stale（不自动重写）
    const staleCount = markStaleByRef({
      projectId: project.id,
      refType: "character",
      refKey: row.name,
      reason: `角色「${row.name}」被人工修改`,
    });

    return Response.json({ ok: true, staleMarked: staleCount });
  }

  if (body.action === "delete-thread") {
    // 硬删除。线索没有"回收站"——如果只是不想看，应该把它标成 paid 或 dormant。
    const row = db
      .prepare("SELECT * FROM threads WHERE id = ? AND project_id = ?")
      .get(body.id, project.id) as ThreadRow | undefined;
    if (!row) return Response.json({ error: "线索不存在" }, { status: 404 });

    db.prepare("DELETE FROM threads WHERE id = ?").run(row.id);
    recordEdit({
      projectId: project.id,
      targetType: "thread",
      targetId: row.id,
      action: "delete-thread",
      before: { title: row.title, status: row.status, planted: row.planted_chapter },
      after: null,
    });

    const staleCount = markStaleByRef({
      projectId: project.id,
      refType: "thread",
      refKey: row.title,
      reason: `线索「${row.title}」被删除`,
    });

    return Response.json({ ok: true, deleted: 1, staleMarked: staleCount });
  }

  if (body.action === "promote-memory") {
    const mem = db
      .prepare("SELECT * FROM memory_items WHERE id = ? AND project_id = ?")
      .get(body.id, project.id) as MemoryItemRow | undefined;
    if (!mem) return Response.json({ error: "情境记忆不存在" }, { status: 404 });
    if (mem.status === "promoted") {
      return Response.json({ error: "这条情境已经升格过" }, { status: 409 });
    }

    const title = (body.title ?? mem.text).slice(0, 20);
    const threadId = newId("th");
    db.prepare(
      `INSERT INTO threads (id, project_id, type, title, detail, planted_chapter, planned_payoff_ch, actual_payoff_ch, status, updated_at)
       VALUES (?, ?, 'foreshadow', ?, ?, ?, NULL, NULL, 'open', ?)`,
    ).run(threadId, project.id, title, mem.text, mem.first_chapter, ts);

    db.prepare(
      `UPDATE memory_items SET status = 'promoted', promoted_thread_id = ?, updated_at = ?
       WHERE id = ?`,
    ).run(threadId, ts, mem.id);

    recordEdit({
      projectId: project.id,
      targetType: "memory",
      targetId: mem.id,
      action: "promote-memory",
      before: { text: mem.text, status: mem.status },
      after: { threadId, title },
    });

    return Response.json({ ok: true, threadId });
  }

  // clear-stale
  if (body.action === "clear-stale") {
    // 确认的同时把本章对齐到当前规则版本，否则下次一检查又会被标脏
    const version = loadManifest().version;
    const ok = clearStale(body.chapterId, version);
    if (!ok) return Response.json({ error: "章节不存在" }, { status: 404 });
    return Response.json({ ok: true });
  }

  // discard-memory
  const memRow = db
    .prepare("SELECT * FROM memory_items WHERE id = ? AND project_id = ? AND status = 'active'")
    .get(body.id, project.id) as MemoryItemRow | undefined;
  if (!memRow) return Response.json({ error: "情境记忆不存在或已失效" }, { status: 404 });

  db.prepare("UPDATE memory_items SET status = 'expired', updated_at = ? WHERE id = ?").run(
    ts,
    memRow.id,
  );
  recordEdit({
    projectId: project.id,
    targetType: "memory",
    targetId: memRow.id,
    action: "discard-memory",
    before: { text: memRow.text, status: memRow.status },
    after: { status: "expired" },
  });
  return Response.json({ ok: true });
}
