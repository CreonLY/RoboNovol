import {
  getDb,
  getOrCreateDefaultProject,
  getSetting,
  listProjects,
  setSetting,
  type ChapterRow,
} from "./db";
import { listAvailableManifests } from "./project/manifest";
import type { Verdict } from "./agent/critic-core";
import type { ChapterOutline } from "./agent/schemas";

/**
 * 工作台持久化快照与项目管理树服务。
 *
 * 解决三个真实体验痛点：
 *   1. 切 Tab / 刷新 / 重开浏览器不丢正文、章纲、校验结果、待批准门禁与步骤进度（SQLite 为唯一真相）；
 *   2. 左侧提供「项目 → 章节历史 / 资产」树形切换，点击即加载对应项目与单章完整快照；
 *   3. 续跑改为人类可读的「章节下拉选择」（展示标题与状态，底层绑定 runId），新章默认承接前一章。
 */

const NEW_CHAPTER_SENTINEL = "__new__";

function cursorKey(projectId: string): string {
  return `workbench.activeChapter.${projectId}`;
}

export function saveActiveChapterCursor(projectId: string, chapterId: string | null): void {
  setSetting(cursorKey(projectId), chapterId ?? NEW_CHAPTER_SENTINEL);
}

export function getActiveChapterCursor(projectId: string): string | null {
  return getSetting(cursorKey(projectId));
}

export type WorkspaceChapterItem = {
  id: string;
  idx: number;
  title: string;
  wordCount: number;
  status: string;
  stale: boolean;
  updatedAt: string;
};

export type WorkspaceRunOption = {
  id: string;
  chapterIdx: number;
  chapterTitle: string;
  status: string;
  error: string | null;
  createdAt: string;
  updatedAt: string;
  /** 面向用户的可读标签（前端下拉框展示，底层 value 绑定 id） */
  label: string;
};

export type WorkspaceProjectNode = {
  id: string;
  title: string;
  genre: string;
  manifestPath: string;
  bibleStatus: string;
  volumeStatus: string;
  chapterCount: number;
  maxChapterIdx: number;
  boundCardCount: number;
  chapters: WorkspaceChapterItem[];
  runs: WorkspaceRunOption[];
};

export type WorkspaceTree = {
  activeProjectId: string;
  activeChapterId: string | null;
  defaultNextChapterIdx: number;
  defaultResumeRunId: string;
  availableManifests: Array<{ label: string; relPath: string }>;
  projects: WorkspaceProjectNode[];
};

export type ChapterSnapshot = {
  mode: "chapter" | "new";
  projectId: string;
  chapterId: string | null;
  chapterIdx: number;
  previousChapterIdx: number | null;
  title: string;
  brief: string;
  draft: string;
  outline: ChapterOutline | null;
  summary: string;
  status: string;
  stale: boolean;
  runId: string | null;
  runStatus: string | null;
  decision: string;
  steps: Array<{ name: string; status: "running" | "done" | "failed"; error?: string }>;
  verdicts: Verdict[];
  usage: { prompt: number; completion: number } | null;
  pendingApproval: {
    chapterId: string;
    chapterIdx: number;
    outline: ChapterOutline;
  } | null;
};

function safeJsonParse<T>(raw: string | null | undefined, fallback: T): T {
  if (!raw) return fallback;
  try {
    return JSON.parse(raw) as T;
  } catch {
    return fallback;
  }
}

function mergeVerdictsById(base: Verdict[], patch: Verdict[]): Verdict[] {
  const map = new Map(base.map((v) => [v.constraintId, v]));
  for (const v of patch) map.set(v.constraintId, v);
  return [...map.values()];
}

const RUN_STATUS_LABEL: Record<string, string> = {
  running: "运行中",
  "awaiting-approval": "待批章纲",
  paused: "已暂停",
  failed: "失败",
  done: "已完成",
};

function formatShortTime(iso: string): string {
  return iso.length >= 16 ? iso.slice(5, 16).replace("T", " ") : iso;
}

/** 根据项目所有历史 run 选出缺省续跑 ID（优先最近未完成任务，否则取最新一次任务）。 */
export function pickDefaultResumeRunId(runs: WorkspaceRunOption[]): string {
  if (runs.length === 0) return "";
  const resumable = runs.find((r) => r.status === "paused" || r.status === "failed");
  if (resumable) return resumable.id;
  return runs[0].id;
}

export function getWorkspaceTree(): WorkspaceTree {
  const db = getDb();
  const activeProject = getOrCreateDefaultProject();
  const allProjects = listProjects();

  const nodes: WorkspaceProjectNode[] = allProjects.map((p) => {
    const chRows = db
      .prepare(
        `SELECT id, idx, title, word_count, status, stale, updated_at
         FROM chapters WHERE project_id = ? ORDER BY idx ASC`,
      )
      .all(p.id) as Array<{
      id: string;
      idx: number;
      title: string;
      word_count: number;
      status: string;
      stale: number;
      updated_at: string;
    }>;

    const titleByIdx = new Map(chRows.map((c) => [c.idx, c.title]));
    const maxChapterIdx = chRows.reduce((m, c) => Math.max(m, c.idx), 0);

    const runRows = db
      .prepare(
        `SELECT id, status, input, error, created_at, updated_at
         FROM runs WHERE project_id = ? ORDER BY created_at DESC LIMIT 30`,
      )
      .all(p.id) as Array<{
      id: string;
      status: string;
      input: string;
      error: string | null;
      created_at: string;
      updated_at: string;
    }>;

    const runs: WorkspaceRunOption[] = runRows.map((r) => {
      const inp = safeJsonParse<{ idx?: number }>(r.input, {});
      const chapterIdx = Number(inp.idx ?? 0);
      const chapterTitle = titleByIdx.get(chapterIdx) || "未命名章节";
      const stLabel = RUN_STATUS_LABEL[r.status] ?? r.status;
      return {
        id: r.id,
        chapterIdx,
        chapterTitle,
        status: r.status,
        error: r.error,
        createdAt: r.created_at,
        updatedAt: r.updated_at,
        label: `第 ${chapterIdx || "?"} 章《${chapterTitle}》 · ${stLabel} · ${formatShortTime(r.updated_at)}`,
      };
    });

    const boundCardCount = Number(
      (
        db
          .prepare("SELECT COUNT(*) n FROM project_cards WHERE project_id = ? AND enabled = 1")
          .get(p.id) as { n: number } | undefined
      )?.n ?? 0,
    );

    return {
      id: p.id,
      title: p.title,
      genre: p.genre,
      manifestPath: p.manifest_path || "projects/starmerc/constraints.json",
      bibleStatus: p.bible_status,
      volumeStatus: p.volume_status,
      chapterCount: chRows.length,
      maxChapterIdx,
      boundCardCount,
      chapters: chRows.map((c) => ({
        id: c.id,
        idx: c.idx,
        title: c.title || `第 ${c.idx} 章`,
        wordCount: c.word_count,
        status: c.status,
        stale: c.stale === 1,
        updatedAt: c.updated_at,
      })),
      runs,
    };
  });

  const activeNode = nodes.find((n) => n.id === activeProject.id) ?? nodes[0];
  const cursor = getActiveChapterCursor(activeProject.id);
  let activeChapterId: string | null = null;
  if (cursor && cursor !== NEW_CHAPTER_SENTINEL) {
    if (activeNode?.chapters.some((c) => c.id === cursor)) {
      activeChapterId = cursor;
    }
  } else if (cursor === null && activeNode && activeNode.chapters.length > 0) {
    activeChapterId = activeNode.chapters[activeNode.chapters.length - 1].id;
  }

  return {
    activeProjectId: activeProject.id,
    activeChapterId,
    defaultNextChapterIdx: (activeNode?.maxChapterIdx ?? 0) + 1,
    defaultResumeRunId: pickDefaultResumeRunId(activeNode?.runs ?? []),
    availableManifests: listAvailableManifests(),
    projects: nodes,
  };
}

export function loadChapterSnapshot(
  projectId: string,
  requestedChapterId?: string | null,
): ChapterSnapshot {
  const db = getDb();
  const maxIdx =
    (
      db
        .prepare("SELECT MAX(idx) AS m FROM chapters WHERE project_id = ?")
        .get(projectId) as { m: number | null } | undefined
    )?.m ?? 0;

  let targetChapter: ChapterRow | undefined;

  if (requestedChapterId === NEW_CHAPTER_SENTINEL) {
    return {
      mode: "new",
      projectId,
      chapterId: null,
      chapterIdx: maxIdx + 1,
      previousChapterIdx: maxIdx > 0 ? maxIdx : null,
      title: "",
      brief: "",
      draft: "",
      outline: null,
      summary: "",
      status: "new",
      stale: false,
      runId: null,
      runStatus: null,
      decision: "",
      steps: [],
      verdicts: [],
      usage: null,
      pendingApproval: null,
    };
  }

  const effectiveId =
    requestedChapterId ??
    (() => {
      const saved = getActiveChapterCursor(projectId);
      return saved === NEW_CHAPTER_SENTINEL ? null : saved;
    })();

  if (effectiveId) {
    targetChapter = db
      .prepare("SELECT * FROM chapters WHERE id = ? AND project_id = ?")
      .get(effectiveId, projectId) as ChapterRow | undefined;
  }

  // 未显式指定为新建态时，默认加载最新一章的历史结果
  if (!targetChapter && getActiveChapterCursor(projectId) !== NEW_CHAPTER_SENTINEL) {
    targetChapter = db
      .prepare("SELECT * FROM chapters WHERE project_id = ? ORDER BY idx DESC LIMIT 1")
      .get(projectId) as ChapterRow | undefined;
  }

  if (!targetChapter) {
    return {
      mode: "new",
      projectId,
      chapterId: null,
      chapterIdx: maxIdx + 1,
      previousChapterIdx: maxIdx > 0 ? maxIdx : null,
      title: "",
      brief: "",
      draft: "",
      outline: null,
      summary: "",
      status: "new",
      stale: false,
      runId: null,
      runStatus: null,
      decision: "",
      steps: [],
      verdicts: [],
      usage: null,
      pendingApproval: null,
    };
  }

  const outline = (() => {
    const parsed = safeJsonParse<ChapterOutline | null>(targetChapter.outline, null);
    return parsed && parsed.title ? parsed : null;
  })();

  // 取该章最近一次 run，还原步骤、校验判定、决策、用量与待批准门禁
  const latestRun = db
    .prepare(
      `SELECT id, status, input, output FROM runs
       WHERE project_id = ? AND CAST(json_extract(input, '$.idx') AS INTEGER) = ?
       ORDER BY created_at DESC LIMIT 1`,
    )
    .get(projectId, targetChapter.idx) as
    | { id: string; status: string; input: string; output: string }
    | undefined;

  let brief = "";
  let decision = "";
  let steps: ChapterSnapshot["steps"] = [];
  let verdicts: Verdict[] = [];
  let usage: ChapterSnapshot["usage"] = null;

  if (latestRun) {
    const inp = safeJsonParse<{ brief?: string }>(latestRun.input, {});
    const out = safeJsonParse<{ decision?: string }>(latestRun.output, {});
    brief = inp.brief ?? "";
    decision = out.decision ?? "";

    const stepRows = db
      .prepare(
        `SELECT name, status, output, error FROM steps
         WHERE run_id = ? ORDER BY seq ASC, started_at ASC`,
      )
      .all(latestRun.id) as Array<{
      name: string;
      status: "running" | "done" | "failed";
      output: string;
      error: string | null;
    }>;

    // 同名 step 取最后一次状态展示
    const stepMap = new Map<string, ChapterSnapshot["steps"][number]>();
    let primaryV: Verdict[] = [];
    let recheckV: Verdict[] = [];

    for (const s of stepRows) {
      stepMap.set(s.name, {
        name: s.name,
        status: s.status,
        error: s.error ?? undefined,
      });
      if (s.status === "done" && s.name === "verify") {
        const arr = safeJsonParse<unknown>(s.output, []);
        if (Array.isArray(arr)) primaryV = arr as Verdict[];
      }
      if (s.status === "done" && s.name === "reverify") {
        const arr = safeJsonParse<unknown>(s.output, []);
        if (Array.isArray(arr)) recheckV = arr as Verdict[];
      }
    }

    steps = [...stepMap.values()];
    verdicts = recheckV.length ? mergeVerdictsById(primaryV, recheckV) : primaryV;

    const u = db
      .prepare(
        `SELECT COALESCE(SUM(prompt_tokens), 0) AS p, COALESCE(SUM(completion_tokens), 0) AS c
         FROM llm_calls WHERE run_id = ? AND status = 'ok'`,
      )
      .get(latestRun.id) as { p: number; c: number } | undefined;
    if (u && (u.p > 0 || u.c > 0)) {
      usage = { prompt: Number(u.p), completion: Number(u.c) };
    }
  }

  const pendingApproval =
    latestRun?.status === "awaiting-approval" && outline
      ? {
          chapterId: targetChapter.id,
          chapterIdx: targetChapter.idx,
          outline,
        }
      : null;

  return {
    mode: "chapter",
    projectId,
    chapterId: targetChapter.id,
    chapterIdx: targetChapter.idx,
    previousChapterIdx: targetChapter.idx > 1 ? targetChapter.idx - 1 : null,
    title: targetChapter.title,
    brief,
    draft: targetChapter.content,
    outline,
    summary: targetChapter.summary,
    status: targetChapter.status,
    stale: targetChapter.stale === 1,
    runId: latestRun?.id ?? null,
    runStatus: latestRun?.status ?? null,
    decision,
    steps,
    verdicts,
    usage,
    pendingApproval,
  };
}
