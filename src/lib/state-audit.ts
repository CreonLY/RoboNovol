import { getDb, newId, nowIso } from "./db";

/**
 * 人工改动的审计。
 *
 * 为什么单独记一张表：系统自己跑出来的东西可以重跑，人改过的东西重跑不回来。
 * 哪天发现"沈砚怎么突然多知道了一件事"，先查这里，而不是翻模型日志。
 *
 * 只记事实（前值/后值），不做解释——解释由看的人来写。
 */
export function recordEdit(args: {
  projectId: string;
  targetType: "character" | "thread" | "memory";
  targetId: string;
  action: string;
  before: unknown;
  after: unknown;
}): void {
  try {
    getDb()
      .prepare(
        `INSERT INTO state_edits
          (id, project_id, target_type, target_id, action, before, after, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        newId("edit"),
        args.projectId,
        args.targetType,
        args.targetId,
        args.action,
        JSON.stringify(args.before ?? {}),
        JSON.stringify(args.after ?? {}),
        nowIso(),
      );
  } catch (e) {
    // 审计失败不能影响主操作
    console.error("[audit] recordEdit failed", e);
  }
}
