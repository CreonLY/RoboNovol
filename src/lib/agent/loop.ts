import { getDb, newId, nowIso, withTransaction } from "../db";
import type { Emit } from "./events";

/**
 * Agent Loop 的最小骨架。
 *
 * 把"Agent"拆开看，它就是一个 while 循环 + 四段确定性代码：
 *
 *   while (!done) {
 *     ctx    = assemble(state)   ← 确定性
 *     msg    = await llm(ctx)    ← 概率性（唯一一段例外）
 *     action = validate(msg)     ← 确定性
 *     state  = apply(state, action) ← 确定性
 *     persist(state)             ← 确定性
 *   }
 *
 * 本文件的 runStep 负责 persist + 事件上报；assemble / validate 分别在
 * assembler.ts 与 gateway.callStructured 里。三者合起来才是完整的 Harness。
 */

export type { AgentEvent, Emit } from "./events";

export type RunStatus = "running" | "done" | "failed" | "paused" | "awaiting-approval";

/** 并发冲突错误（同章并发生成 / 重复续跑 / 章节版本过期）。 */
export class ConflictError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ConflictError";
  }
}

/** 单次租约时长：足够覆盖一次模型慢调用，进程硬崩后也能在过期后自动释放。 */
export const RUN_LEASE_MS = 5 * 60 * 1000;

function leaseUntilIso(ms = RUN_LEASE_MS): string {
  return new Date(Date.now() + ms).toISOString();
}

function releaseExpiredChapterRuns(
  projectId: string,
  chapterIdx: number,
  excludeRunId?: string,
): { id: string; lease_until: string | null } | undefined {
  const db = getDb();
  const now = nowIso();
  const active = db
    .prepare(
      `SELECT id, lease_until FROM runs
       WHERE project_id = ?
         AND status = 'running'
         AND CAST(json_extract(input, '$.idx') AS INTEGER) = ?`,
    )
    .all(projectId, chapterIdx) as { id: string; lease_until: string | null }[];

  for (const r of active) {
    if (excludeRunId && r.id === excludeRunId) continue;
    const expired = !r.lease_until || r.lease_until <= now;
    if (expired) {
      db.prepare(
        `UPDATE runs SET status = 'paused', error = '租约过期，已自动释放', lease_until = NULL, updated_at = ?
         WHERE id = ?`,
      ).run(now, r.id);
    } else {
      return r;
    }
  }
  return undefined;
}

export function startRun(
  projectId: string,
  kind: string,
  input: unknown,
  opts: { chapterIdx?: number; leaseMs?: number } = {},
): string {
  return withTransaction(() => {
    const db = getDb();
    const ts = nowIso();

    if (opts.chapterIdx !== undefined) {
      const busy = releaseExpiredChapterRuns(projectId, opts.chapterIdx);
      if (busy) {
        throw new ConflictError(
          `第 ${opts.chapterIdx} 章已有正在运行的任务（${busy.id}），请等待完成或先取消`,
        );
      }
      // 同一章发起新生成时，把旧的待审批任务标为 paused，避免审批时出现多任务歧义
      db.prepare(
        `UPDATE runs
         SET status = 'paused', error = '已被新的生成任务取代', lease_until = NULL, updated_at = ?
         WHERE project_id = ?
           AND status = 'awaiting-approval'
           AND CAST(json_extract(input, '$.idx') AS INTEGER) = ?`,
      ).run(ts, projectId, opts.chapterIdx);
    }

    const id = newId("run");
    db.prepare(
      `INSERT INTO runs (id, project_id, kind, status, input, output, lease_until, created_at, updated_at)
       VALUES (?, ?, ?, 'running', ?, '{}', ?, ?, ?)`,
    ).run(id, projectId, kind, JSON.stringify(input ?? {}), leaseUntilIso(opts.leaseMs), ts, ts);
    return id;
  });
}

/**
 * 抢占已有 run 的执行租约（resume / approve 共用）。
 *
 * 原子检查：防止两个标签页同时点"续跑"或"批准"，导致同一步骤被执行两次。
 */
export function claimRunLease(args: {
  runId: string;
  projectId?: string;
  chapterIdx?: number;
  expectedStatuses?: RunStatus[];
  leaseMs?: number;
}): void {
  withTransaction(() => {
    const db = getDb();
    const now = nowIso();
    const row = db
      .prepare("SELECT id, status, lease_until FROM runs WHERE id = ?")
      .get(args.runId) as { id: string; status: RunStatus; lease_until: string | null } | undefined;

    if (!row) throw new Error(`run ${args.runId} 不存在`);

    if (row.status === "running" && row.lease_until && row.lease_until > now) {
      throw new ConflictError(`任务 ${args.runId} 正在执行中，请勿重复操作`);
    }

    if (args.expectedStatuses && !args.expectedStatuses.includes(row.status)) {
      throw new ConflictError(`任务 ${args.runId} 当前状态为 ${row.status}，无法执行该操作`);
    }

    if (args.projectId !== undefined && args.chapterIdx !== undefined) {
      const busy = releaseExpiredChapterRuns(args.projectId, args.chapterIdx, args.runId);
      if (busy) {
        throw new ConflictError(
          `第 ${args.chapterIdx} 章已有其他正在运行的任务（${busy.id}），请等待完成或先取消`,
        );
      }
    }

    db.prepare(
      `UPDATE runs SET status = 'running', error = NULL, lease_until = ?, updated_at = ?
       WHERE id = ?`,
    ).run(leaseUntilIso(args.leaseMs), now, args.runId);
  });
}

/** 续租：长耗时流式生成期间由 checkpoint / step 定期刷新，防止误判过期。 */
export function touchRunLease(runId: string, leaseMs = RUN_LEASE_MS): void {
  getDb()
    .prepare(
      `UPDATE runs SET lease_until = ?, updated_at = ? WHERE id = ? AND status = 'running'`,
    )
    .run(leaseUntilIso(leaseMs), nowIso(), runId);
}

export function finishRun(
  runId: string,
  status: RunStatus,
  output: unknown = {},
  error?: string,
): void {
  getDb()
    .prepare(
      `UPDATE runs SET status = ?, output = ?, error = ?, lease_until = NULL, updated_at = ? WHERE id = ?`,
    )
    .run(status, JSON.stringify(output ?? {}), error ?? null, nowIso(), runId);
}

/**
 * 执行一个 step 并落盘。
 *
 * 为什么每一步都要落盘而不是等整个 run 结束再写：
 *   长文本生成动辄几分钟。中途断网、刷新页面、进程被杀，都会丢结果。
 *   落盘后可以"断点续跑"，这是 Harness 相对裸调 API 最实际的工程价值。
 */
export async function runStep<T>(args: {
  runId: string;
  seq: number;
  name: string;
  input?: unknown;
  emit: Emit;
  fn: (stepId: string) => Promise<T>;
}): Promise<T> {
  const db = getDb();
  const id = newId("step");
  const started = nowIso();

  touchRunLease(args.runId);

  db.prepare(
    `INSERT INTO steps (id, run_id, seq, name, status, input, output, started_at)
     VALUES (?, ?, ?, ?, 'running', ?, '{}', ?)`,
  ).run(id, args.runId, args.seq, args.name, JSON.stringify(args.input ?? {}), started);

  args.emit({ type: "step", name: args.name, seq: args.seq, status: "running", stepId: id });

  try {
    const output = await args.fn(id);
    db.prepare(
      `UPDATE steps SET status = 'done', output = ?, finished_at = ? WHERE id = ?`,
    ).run(JSON.stringify(output ?? {}), nowIso(), id);
    touchRunLease(args.runId);
    args.emit({ type: "step", name: args.name, seq: args.seq, status: "done", stepId: id });
    return output;
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    db.prepare(
      `UPDATE steps SET status = 'failed', error = ?, finished_at = ? WHERE id = ?`,
    ).run(message, nowIso(), id);
    args.emit({
      type: "step",
      name: args.name,
      seq: args.seq,
      status: "failed",
      stepId: id,
      error: message,
    });
    throw err;
  }
}
