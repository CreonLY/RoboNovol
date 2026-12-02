import {
  getDb,
  getOrCreateDefaultProject,
  newId,
  nowIso,
  type CharacterRow,
  type ChapterRow,
  type MemoryItemRow,
  type ProjectRow,
  type ThreadRow,
} from "../db";
import {
  activeConstraints,
  loadManifest,
  type ProjectManifest,
} from "../project/manifest";
import {
  buildRevisionMessages,
  critiqueWithLLM,
  decideAction,
  deterministicVerdicts,
  reviseText,
  type CritiqueContext,
  type Verdict,
} from "./critic";
import { loadModelConfig, resolveRoleConfig, type ModelConfig } from "../config";
import { callStructured, streamChat, CancelledError, type Usage } from "../llm/gateway";
import { assembleDraftContext, assembleOutlineContext, type StoryState } from "./assembler";
import {
  ChapterIntentSchema,
  buildChapterOutlineSchema,
  normalizeTitle,
  type ChapterExtract,
  type ChapterIntent,
  type ChapterOutline,
} from "./schemas";
import { extractChapterState } from "./extract";
import { applyChapterExtract } from "./state-apply";
import { buildExpandMessages, expandChapter } from "./expand";
import { propagateManifestChange, recordChapterRefs, stampManifestVersion } from "../stale";
import { finishRun, runStep, startRun } from "./loop";
import type { Emit } from "./events";

/**
 * Workflow 层 = Service 层的 SOP。
 *
 * 一次"生成一章"被拆成四个 step：
 *   1. outline：结构化输出（JSON 契约 + 校验 + 自修复）
 *   2. draft  ：流式输出，**增量落盘**（崩溃能捞回半章）
 *   3. verify ：先代码判定，再 LLM 判定
 *   4. revise ：仅在需要时，最多一次
 *
 * 为什么必须拆：四个阶段的失败语义完全不同——章纲错了可以重生成，
 * 正文写到一半断了要保留，验收失败要定向重写。拆开之后重试粒度才对得上。
 *
 * 为什么每一步都落盘：`steps` 不是日志，是可续跑的状态机。
 * resumeRun() 靠它算出"从哪一步接着跑"。
 */

const FLUSH_CHARS = 400;
const FLUSH_MS = 2_000;

export type GenerateChapterInput = {
  chapterIdx?: number;
  brief?: string;
  tokenBudget?: number;
  /** 本章约束意图由作者决定，不交给模型。见 schemas.ts 的 ChapterIntent。 */
  intent?: Partial<ChapterIntent>;
  /** 跳过章纲批准（默认 false：生成到章纲就停，等人批） */
  skipApproval?: boolean;
};

export type GenerateChapterResult = {
  runId: string;
  chapterId: string;
  chapterIdx: number;
  words: number;
};

function countWords(text: string): number {
  // 中文场景下，"去掉空白后的字符数"比空格分词更接近读者的字数直觉
  return text.replace(/\s/g, "").length;
}

function parseOutline(raw: string | undefined): ChapterOutline | undefined {
  if (!raw || raw === "{}") return undefined;
  try {
    const parsed = JSON.parse(raw) as ChapterOutline;
    return parsed?.title ? parsed : undefined;
  } catch {
    return undefined;
  }
}

function loadStoryState(projectId: string, nextIdx: number): StoryState {
  const db = getDb();
  const project = getOrCreateDefaultProject();

  const characters = db
    .prepare("SELECT * FROM characters WHERE project_id = ? ORDER BY role, name")
    .all(projectId) as CharacterRow[];

  const openThreads = db
    .prepare(
      `SELECT * FROM threads
       WHERE project_id = ? AND status IN ('open', 'active', 'dormant')
       ORDER BY id`,
    )
    .all(projectId) as ThreadRow[];

  const manifest = loadManifest();

  const memories = db
    .prepare(
      `SELECT * FROM memory_items
       WHERE project_id = ? AND status = 'active' AND (? - last_chapter) <= ?
       ORDER BY last_chapter DESC LIMIT 12`,
    )
    .all(projectId, nextIdx, manifest.defaults.memoryTtl) as MemoryItemRow[];

  const prev = db
    .prepare(
      `SELECT content FROM chapters
       WHERE project_id = ? AND idx < ? AND length(content) > 0
       ORDER BY idx DESC LIMIT 1`,
    )
    .get(projectId, nextIdx) as { content: string } | undefined;

  return {
    project,
    characters: characters.map((c) => ({ ...c })),
    openThreads: openThreads.map((t) => ({ ...t })),
    constraints: activeConstraints(
      manifest,
      characters.map((c) => c.name),
    ),
    memories: memories.map((m) => ({ ...m })),
    previousTail: prev?.content ? prev.content.slice(-1600) : "",
    nextIdx,
  };
}

function nextChapterIdx(projectId: string): number {
  const row = getDb()
    .prepare("SELECT MAX(idx) AS m FROM chapters WHERE project_id = ?")
    .get(projectId) as { m: number | null } | undefined;
  return (row?.m ?? 0) + 1;
}

function upsertChapter(args: {
  projectId: string;
  idx: number;
  patch: Partial<
    Pick<ChapterRow, "title" | "outline" | "content" | "summary" | "word_count" | "status">
  >;
}): string {
  const db = getDb();
  const existing = db
    .prepare("SELECT * FROM chapters WHERE project_id = ? AND idx = ?")
    .get(args.projectId, args.idx) as ChapterRow | undefined;

  if (!existing) {
    const id = newId("ch");
    const ts = nowIso();
    db.prepare(
      `INSERT INTO chapters (id, project_id, idx, title, outline, content, summary, word_count, status, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    ).run(
      id,
      args.projectId,
      args.idx,
      args.patch.title ?? "",
      args.patch.outline ?? "{}",
      args.patch.content ?? "",
      args.patch.summary ?? "",
      args.patch.word_count ?? 0,
      args.patch.status ?? "draft",
      ts,
      ts,
    );
    return id;
  }

  db.prepare(
    `UPDATE chapters
     SET title = ?, outline = ?, content = ?, summary = ?, word_count = ?, status = ?, updated_at = ?
     WHERE id = ?`,
  ).run(
    args.patch.title ?? existing.title,
    args.patch.outline ?? existing.outline,
    args.patch.content ?? existing.content,
    args.patch.summary ?? existing.summary,
    args.patch.word_count ?? existing.word_count,
    args.patch.status ?? existing.status,
    nowIso(),
    existing.id,
  );
  return existing.id;
}

/**
 * 章纲 → 线索表。纯确定性写入。
 *
 * 模型只在章纲里声明"我要埋什么、收什么"，真正的记账由代码完成。
 * 模型永远没有权限直接改线索状态。
 */
function applyThreads(projectId: string, idx: number, outline: ChapterOutline): void {
  const db = getDb();
  const ts = nowIso();

  for (const title of outline.threadsToPlant) {
    const t = title.trim();
    if (!t) continue;
    db.prepare(
      `INSERT INTO threads (id, project_id, type, title, detail, planted_chapter, planned_payoff_ch, actual_payoff_ch, status, updated_at)
       VALUES (?, ?, 'foreshadow', ?, ?, ?, NULL, NULL, 'open', ?)`,
    ).run(newId("th"), projectId, t, `第 ${idx} 章埋设`, idx, ts);
  }

  // 回收：用归一化后的标题匹配。旧数据里有带「」的标题，也有 active 状态的线，
  // 所以按 id 更新而不是按裸标题做 SQL 匹配。
  const open = db
    .prepare(
      `SELECT id, title FROM threads
       WHERE project_id = ? AND status IN ('open', 'active', 'dormant')`,
    )
    .all(projectId) as { id: string; title: string }[];
  const byNorm = new Map(open.map((t) => [normalizeTitle(t.title), t.id]));

  for (const raw of outline.threadsToPayoff) {
    const id = byNorm.get(normalizeTitle(raw));
    if (!id) continue; // 匹配不到就静默跳过——宁可漏记，也不能写错状态
    db.prepare(
      `UPDATE threads SET status = 'paid', actual_payoff_ch = ?, updated_at = ? WHERE id = ?`,
    ).run(idx, ts, id);
  }
}

function stepDone(runId: string, name: string): boolean {
  const row = getDb()
    .prepare(
      `SELECT 1 AS ok FROM steps WHERE run_id = ? AND name = ? AND status = 'done' LIMIT 1`,
    )
    .get(runId, name) as { ok: number } | undefined;
  return Boolean(row);
}

/**
 * 用调用账本求和，而不是在内存里累加。
 *
 * 原因：续跑时会跳过前面的 step，内存里的累加器归零，报出来的 token 就是错的
 * （真实踩到过：resume 之后 usage 报 0）。
 * `llm_calls` 本来就是唯一真相，直接查它最可靠，也覆盖 critic / revise 的调用。
 */
function sumUsage(runId: string): Usage {
  const row = getDb()
    .prepare(
      `SELECT COALESCE(SUM(prompt_tokens), 0) AS p, COALESCE(SUM(completion_tokens), 0) AS c
       FROM llm_calls WHERE run_id = ? AND status = 'ok'`,
    )
    .get(runId) as { p: number; c: number } | undefined;
  return {
    promptTokens: Number(row?.p ?? 0),
    completionTokens: Number(row?.c ?? 0),
  };
}

function storedVerdicts(runId: string, stepName = "verify"): Verdict[] {
  const row = getDb()
    .prepare(
      `SELECT output FROM steps WHERE run_id = ? AND name = ? AND status = 'done'
       ORDER BY seq DESC, started_at DESC LIMIT 1`,
    )
    .get(runId, stepName) as { output: string } | undefined;
  if (!row) return [];
  try {
    const parsed: unknown = JSON.parse(row.output);
    return Array.isArray(parsed) ? (parsed as Verdict[]) : [];
  } catch {
    return [];
  }
}

/** 用新判定覆盖同 id 的旧判定，其余保留。 */
function mergeVerdicts(base: Verdict[], patch: Verdict[]): Verdict[] {
  const map = new Map(base.map((v) => [v.constraintId, v]));
  for (const v of patch) map.set(v.constraintId, v);
  return [...map.values()];
}

/** 续跑起点：从哪个 step 开始重做。 */
type ResumePoint = {
  startAt: 1 | 2 | 3 | 4;
  outline?: ChapterOutline;
  text: string;
  chapterId: string;
};

type PipelineArgs = {
  runId: string;
  cfg: ModelConfig;
  manifest: ProjectManifest;
  project: ProjectRow;
  idx: number;
  brief: string;
  intent: ChapterIntent;
  budget: number;
  emit: Emit;
  signal?: AbortSignal;
  /** 章纲生成后是否停下来等人工批准（阶段 3 的 HITL 门禁） */
  requireApproval?: boolean;
  resume: ResumePoint;
};

async function runPipeline(args: PipelineArgs): Promise<GenerateChapterResult> {
  const {
    runId,
    cfg,
    manifest,
    project,
    idx,
    brief,
    intent,
    budget,
    emit,
    signal,
    requireApproval = false,
    resume,
  } = args;

  // 世界规则升过版的话，先把受影响的旧章标出来（幂等，随时可跑）
  propagateManifestChange(project.id, manifest.version);
  const state = loadStoryState(project.id, idx);

  let chapterId = resume.chapterId;
  let outline = resume.outline;
  let text = resume.text;
  let usageTotal: Usage = { promptTokens: 0, completionTokens: 0 };

  try {
    // ── Step 1：章纲（结构化输出 + 契约校验） ────────────────────────────
    if (!outline) {
      const produced = await runStep<ChapterOutline>({
        runId,
        seq: 1,
        name: "outline",
        emit,
        fn: async (stepId) => {
          const ctx = assembleOutlineContext(state, brief, budget, intent);
          emit({
            type: "context",
            step: "outline",
            sections: ctx.sections,
            totalTokens: ctx.totalTokens,
            budget: ctx.budget,
          });
          const res = await callStructured({
            cfg: resolveRoleConfig(cfg, "outline"),
            messages: ctx.messages,
            schema: buildChapterOutlineSchema({
              intent,
              manifest,
              characterNames: state.characters.map((c) => c.name),
              threadTitles: state.openThreads.map((t) => t.title),
            }),
            runId,
            stepId,
            signal,
          });
          usageTotal = {
            promptTokens: usageTotal.promptTokens + res.usage.promptTokens,
            completionTokens: usageTotal.completionTokens + res.usage.completionTokens,
          };
          return res.data;
        },
      });

      outline = produced;
      chapterId = upsertChapter({
        projectId: project.id,
        idx,
        patch: {
          title: produced.title,
          outline: JSON.stringify(produced),
          status: "outlined",
        },
      });
      // 线索的落库刻意推迟到"章节被接受"之后（见 Step 6 前）。
      // 否则被 block 的章节会在线索表里留下幽灵伏笔。
      // 依赖引用与契约版本必须立刻记：stale 传播靠它，而且和"是否被接受"无关。
      getDb()
        .prepare(
          `UPDATE chapters SET contract_version = CASE WHEN contract_version = 0 THEN 1 ELSE contract_version END
           WHERE id = ?`,
        )
        .run(chapterId);
      recordChapterRefs(project.id, chapterId, produced);
      stampManifestVersion(chapterId, manifest.version);

      emit({ type: "outline", data: produced, chapterId });

      // ── 阶段 3 的门禁：章纲生成完就停，等人改、等人批 ──
      // 只在"这次真的生成了章纲"时触发；从批准进来的续跑（resume.outline 已给）不会再停。
      if (requireApproval) {
        emit({
          type: "approval-required",
          chapterId,
          chapterIdx: idx,
          data: produced,
        });
        finishRun(runId, "awaiting-approval", { chapterId, idx });
        return { runId, chapterId, chapterIdx: idx, words: 0 };
      }

      // 跳过批准时，新角色立刻建档（批准路径则在 continueAfterApproval 里建）
      ensureCharacters(project.id, produced.newCharacters, idx);
    }
    const ol = outline;

    // ── Step 2：正文（流式 + 增量落盘） ─────────────────────────────────
    if (resume.startAt <= 2) {
      text = "";
      let lastFlushed = 0;
      let lastFlushAt = Date.now();

      const flush = (status: "streaming" | "drafted") => {
        upsertChapter({
          projectId: project.id,
          idx,
          patch: {
            title: ol.title,
            content: text,
            word_count: countWords(text),
            status,
          },
        });
      };

      await runStep<void>({
        runId,
        seq: 2,
        name: "draft",
        emit,
        fn: async (stepId) => {
          const ctx = assembleDraftContext(state, ol, budget);
          emit({
            type: "context",
            step: "draft",
            sections: ctx.sections,
            totalTokens: ctx.totalTokens,
            budget: ctx.budget,
          });

          for await (const ev of streamChat(resolveRoleConfig(cfg, "draft"), ctx.messages, {
            runId,
            stepId,
            signal,
          })) {
            if (ev.type === "delta") {
              text += ev.text;
              emit({ type: "delta", text: ev.text });

              // 双阈值：字数够多或时间够久就落一次，避免小模型频繁写盘
              const due =
                text.length - lastFlushed >= FLUSH_CHARS ||
                Date.now() - lastFlushAt >= FLUSH_MS;
              if (due) {
                flush("streaming");
                lastFlushed = text.length;
                lastFlushAt = Date.now();
                emit({ type: "checkpoint", chapterId, chars: text.length });
              }
            } else {
              usageTotal = {
                promptTokens: usageTotal.promptTokens + ev.usage.promptTokens,
                completionTokens: usageTotal.completionTokens + ev.usage.completionTokens,
              };
              emit({ type: "usage", usage: ev.usage });
            }
          }

          // 正文生成完毕立刻落盘并标记 drafted：即使后面验收崩了，正文不会丢
          flush("drafted");
          emit({ type: "checkpoint", chapterId, chars: text.length });
        },
      });
    }

    // ── Step 3：验收（先代码判定，再 LLM 判定） ──────────────────────────
    // ── Step 2b：硬下限不足时强制扩写一次 ──────────────────────────────
    // 下限是硬的：不足就补。上限是软的：写长一点不处理。
    // 只做一次，不循环——循环扩写的结果一定是注水。
    const minWords = manifest.defaults.targetWords.min;
    const softMax = Math.round(manifest.defaults.targetWords.max * 1.2);
    if (!stepDone(runId, "expand") && countWords(text) < minWords) {
      const before = countWords(text);
      const expanded = await runStep<string>({
        runId,
        seq: 2,
        name: "expand",
        emit,
        fn: async (stepId) =>
          expandChapter({
            cfg: resolveRoleConfig(cfg, "expand"),
            messages: buildExpandMessages({
              text,
              outline: ol,
              currentWords: before,
              minWords,
              maxWords: softMax,
            }),
            runId,
            stepId,
            signal,
          }),
      });

      text = expanded;
      const after = countWords(text);
      upsertChapter({
        projectId: project.id,
        idx,
        patch: { content: text, word_count: after, status: "drafted" },
      });
      emit({ type: "expanded", text, words: after, met: after >= minWords });
    }

    let verdicts: Verdict[];
    if (resume.startAt <= 3) {
      verdicts = await runStep<Verdict[]>({
        runId,
        seq: 3,
        name: "verify",
        emit,
        fn: async (stepId) => {
          const ctx: CritiqueContext = {
            text,
            wordCount: countWords(text),
            characterNames: state.characters.map((c) => c.name),
            threadTitles: state.openThreads.map((t) => t.title),
            outline: ol,
          };

          const codeVerdicts = deterministicVerdicts(ctx, state.constraints);
          const llmVerdicts = await critiqueWithLLM({
            cfg: resolveRoleConfig(cfg, "critic"),
            ctx,
            constraints: state.constraints,
            obligations: ol.obligations,
            runId,
            stepId,
            signal,
          });

          const merged = [...codeVerdicts, ...llmVerdicts];
          emit({ type: "verdicts", verdicts: merged, phase: "primary" });
          return merged;
        },
      });
    } else {
      verdicts = storedVerdicts(runId);
      // 续跑时把上一次的复验结果一并算进来，避免把"已修好"的重新当成 fail
      const recheck = storedVerdicts(runId, "reverify");
      if (recheck.length) verdicts = mergeVerdicts(verdicts, recheck);
      if (verdicts.length) emit({ type: "verdicts", verdicts, phase: "primary" });
    }

    let decision = decideAction(verdicts, state.constraints);
    emit({ type: "decision", action: decision.action, reasons: decision.reasons });
    let finalDecision: "accept" | "rewrite" | "block" = decision.action;

    // ── Step 4：定向重写（仅在需要时，最多一次） ────────────────────────
    // 注意：只有在"没有重做过正文"的前提下，旧的 revise 结果才作数。
    // 重做了 draft 就必须重新判定是否能沿用旧修订。
    const priorReviseUsable = resume.startAt >= 3 && stepDone(runId, "revise");

    if (decision.action === "rewrite" && !priorReviseUsable) {
      const revised = await runStep<string>({
        runId,
        seq: 4,
        name: "revise",
        emit,
        fn: async (stepId) => {
          const messages = buildRevisionMessages({
            text,
            verdicts,
            constraints: state.constraints,
            outline: ol,
          });
          return reviseText({ cfg: resolveRoleConfig(cfg, "revise"), messages, runId, stepId, signal });
        },
      });
      text = revised;
      emit({ type: "revision", text });

      // ── Step 5：复验 ────────────────────────────────────────────────────
      // 两条规则：
      //   1. 代码类判定（字数 / 正则 / 引用）**全量重跑**——零成本，且文本变了就该重算。
      //      真实踩过：revise 把字数从 2936 改到 3466，复验只查 vow-2，字数没人复核。
      //   2. LLM 类判定只查上次 fail 的——省 token。
      const failedIds = verdicts.filter((v) => v.status === "fail").map((v) => v.constraintId);
      if (failedIds.length > 0) {
        const recheck = await runStep<Verdict[]>({
          runId,
          seq: 5,
          name: "reverify",
          emit,
          fn: async (stepId) => {
            const ctx: CritiqueContext = {
              text,
              wordCount: countWords(text),
              characterNames: state.characters.map((c) => c.name),
              threadTitles: state.openThreads.map((t) => t.title),
              outline: ol,
            };
            const codeVerdicts = deterministicVerdicts(ctx, state.constraints);
            const llmVerdicts = await critiqueWithLLM({
              cfg: resolveRoleConfig(cfg, "critic"),
              ctx,
              constraints: state.constraints,
              obligations: ol.obligations,
              runId,
              stepId,
              onlyIds: failedIds,
              signal,
            });
            const merged = [...codeVerdicts, ...llmVerdicts];
            emit({ type: "verdicts", verdicts: merged, phase: "recheck" });
            return merged;
          },
        });

        verdicts = mergeVerdicts(verdicts, recheck);
        decision = decideAction(verdicts, state.constraints);

        if (decision.action === "accept") {
          finalDecision = "accept";
          emit({ type: "decision", action: "accept", reasons: ["定向重写后复验通过"] });
        } else {
          // 重写只做一次。仍未通过就停下来交给人，不要自动循环烧 token。
          finalDecision = "block";
          emit({
            type: "decision",
            action: "block",
            reasons: ["定向重写一次后仍未通过，需要人工介入", ...decision.reasons],
          });
        }
      }
    } else if (decision.action === "rewrite" && priorReviseUsable) {
      // 已经改过一次且复验仍不过（或没有复验记录）→ 不再自动重写
      finalDecision = "block";
      emit({
        type: "decision",
        action: "block",
        reasons: ["已重写过一次，复验仍未通过，需要人工介入", ...decision.reasons],
      });
    }

    const words = countWords(text);
    upsertChapter({
      projectId: project.id,
      idx,
      patch: { content: text, word_count: words, status: "drafted" },
    });

    // ── Step 6：章末事实抽取 + 写回 ────────────────────────────────────
    // 被 block 的章节不进状态：内容没被认可，就不该污染世界状态。
    let extractSummary = "";
    if (finalDecision !== "block" && !stepDone(runId, "extract")) {
      // 线索同理：章纲声明的新埋伏笔/回收，只有章节被接受才落库。
      applyThreads(project.id, idx, ol);

      const extract = await runStep<ChapterExtract>({
        runId,
        seq: 6,
        name: "extract",
        emit,
        fn: async (stepId) =>
          extractChapterState({
            cfg: resolveRoleConfig(cfg, "extract"),
            text,
            outline: ol,
            state,
            runId,
            stepId,
            signal,
          }),
      });

      const applied = applyChapterExtract({
        projectId: project.id,
        idx,
        extract,
        text,
        memoryTtl: manifest.defaults.memoryTtl,
      });
      extractSummary = extract.summary;

      upsertChapter({ projectId: project.id, idx, patch: { summary: extract.summary } });
      emit({ type: "state", ...applied });
    }

    // 以账本为准：覆盖本次 run 的全部调用，包括 critic 与 revise，也包括续跑前已发生的调用
    const finalUsage = sumUsage(runId);

    finishRun(runId, "done", {
      chapterId,
      idx,
      words,
      decision: finalDecision,
      usage: finalUsage,
      summary: extractSummary,
    });
    emit({
      type: "done",
      chapterId,
      chapterIdx: idx,
      words,
      usage: finalUsage,
      decision: finalDecision,
    });

    return { runId, chapterId, chapterIdx: idx, words };
  } catch (err) {
    if (err instanceof CancelledError) {
      // 取消不是失败：run 标 paused，正文保留在最后一个 checkpoint，可以 resume 接着做
      finishRun(runId, "paused", { chapterId, idx, usage: sumUsage(runId) }, "已取消");
      throw err;
    }
    const message = err instanceof Error ? err.message : String(err);
    finishRun(runId, "failed", { chapterId, idx, usage: sumUsage(runId) }, message);
    throw err;
  }
}

export async function generateChapter(
  input: GenerateChapterInput,
  emit: Emit,
  opts: { signal?: AbortSignal } = {},
): Promise<GenerateChapterResult> {
  const cfg = loadModelConfig();
  const project = getOrCreateDefaultProject();
  const idx = input.chapterIdx ?? nextChapterIdx(project.id);
  const budget = input.tokenBudget ?? 12_000;
  const intent = ChapterIntentSchema.parse(input.intent ?? {});
  const manifest = loadManifest();

  const runId = startRun(project.id, "generate-chapter", {
    idx,
    brief: input.brief ?? "",
    intent,
  });
  emit({ type: "run", runId, chapterIdx: idx });

  return runPipeline({
    runId,
    cfg,
    manifest,
    project,
    idx,
    brief: input.brief ?? "",
    intent,
    budget,
    emit,
    signal: opts.signal,
    requireApproval: !input.skipApproval,
    resume: { startAt: 1, text: "", chapterId: "" },
  });
}

/** 把章纲声明的"新角色"建档。批准时才建，之前只在草案里。 */
function ensureCharacters(
  projectId: string,
  list: ChapterOutline["newCharacters"],
  idx: number,
): number {
  if (!list || list.length === 0) return 0;
  const db = getDb();
  const ts = nowIso();
  const existing = new Set(
    (db.prepare("SELECT name FROM characters WHERE project_id = ?").all(projectId) as {
      name: string;
    }[]).map((c) => c.name),
  );

  let created = 0;
  for (const c of list) {
    if (existing.has(c.name)) continue;
    db.prepare(
      `INSERT INTO characters (id, project_id, name, role, goal, knows, doesnt_know, constraints, state, last_seen_chapter, updated_at)
       VALUES (?, ?, ?, ?, ?, '[]', '[]', '[]', '{}', ?, ?)`,
    ).run(newId("char"), projectId, c.name, c.role || "配角", c.goal || "", idx, ts);
    existing.add(c.name);
    created += 1;
  }
  return created;
}

/**
 * 校验人工编辑过的章纲。
 *
 * 用 intent=auto 校验：作者的手改**优先于**生成时的 must/none 意图——
 * 人改的东西不该被之前给模型的指令拦住。但结构（beats 数量、伏笔长度、
 * 引用存在性）仍然要过，因为下游代码依赖这些不变量。
 */
export function checkOutlineEdit(raw: unknown): ChapterOutline {
  const project = getOrCreateDefaultProject();
  const manifest = loadManifest();
  const db = getDb();

  const characterNames = (
    db.prepare("SELECT name FROM characters WHERE project_id = ?").all(project.id) as {
      name: string;
    }[]
  ).map((c) => c.name);

  const threadTitles = (
    db
      .prepare(
        `SELECT title FROM threads WHERE project_id = ? AND status IN ('open','active','dormant')`,
      )
      .all(project.id) as { title: string }[]
  ).map((t) => t.title);

  const schema = buildChapterOutlineSchema({
    intent: { mode: "auto", constraintIds: [] },
    manifest,
    characterNames,
    threadTitles,
  });

  const parsed = schema.safeParse(raw);
  if (!parsed.success) {
    const issues = parsed.error.issues
      .map((i) => `${i.path.join(".") || "(root)"}: ${i.message}`)
      .join("；");
    throw new Error(`章纲校验失败：${issues}`);
  }
  return parsed.data;
}

/**
 * 批准章纲并继续生成（阶段 3 的第二段）。
 *
 * 从"等待批准"的 run 接着跑，沿用原 runId，trace 连续。
 * 如果带了 outline，就先校验、落库，再用它生成正文——作者改过的版本才是剧本。
 */
export async function continueAfterApproval(args: {
  chapterId: string;
  outline?: unknown;
  emit: Emit;
  signal?: AbortSignal;
}): Promise<GenerateChapterResult> {
  const db = getDb();
  const chapter = db
    .prepare("SELECT * FROM chapters WHERE id = ?")
    .get(args.chapterId) as ChapterRow | undefined;
  if (!chapter) throw new Error("章节不存在");

  const project = getOrCreateDefaultProject();
  const manifest = loadManifest();
  const cfg = loadModelConfig();

  const waiting = db
    .prepare("SELECT id, input FROM runs WHERE status = 'awaiting-approval' ORDER BY created_at DESC")
    .all() as { id: string; input: string }[];

  const hit = waiting.find((r) => {
    try {
      return Number(JSON.parse(r.input).idx) === chapter.idx;
    } catch {
      return false;
    }
  });
  if (!hit) throw new Error("没有等待批准的生成任务（可能已批准或已取消）");

  let runInput: { idx?: number; brief?: string; intent?: unknown } = {};
  try {
    runInput = JSON.parse(hit.input);
  } catch {
    // 用默认值
  }
  const intent = ChapterIntentSchema.parse(runInput.intent ?? {});

  const outline = args.outline
    ? checkOutlineEdit(args.outline)
    : parseOutline(chapter.outline);

  if (!outline) throw new Error("章纲为空，无法继续");

  // 章纲里声明的新角色，到批准这一刻才建档（作者可能已经把它删掉了）
  ensureCharacters(project.id, outline.newCharacters, chapter.idx);

  upsertChapter({
    projectId: project.id,
    idx: chapter.idx,
    patch: {
      title: outline.title,
      outline: JSON.stringify(outline),
      status: "approved",
    },
  });

  // 批准 = 冻结一次契约。版本 +1，依赖重新登记（作者可能改了出场角色/义务）
  db.prepare("UPDATE chapters SET contract_version = contract_version + 1 WHERE id = ?").run(
    chapter.id,
  );
  recordChapterRefs(project.id, chapter.id, outline);
  stampManifestVersion(chapter.id, manifest.version);

  db.prepare("UPDATE runs SET status = 'running', updated_at = ? WHERE id = ?").run(
    nowIso(),
    hit.id,
  );
  args.emit({ type: "resumed", runId: hit.id, fromStep: "draft", chapterIdx: chapter.idx });

  return runPipeline({
    runId: hit.id,
    cfg,
    manifest,
    project,
    idx: chapter.idx,
    brief: runInput.brief ?? "",
    intent,
    budget: 12_000,
    emit: args.emit,
    signal: args.signal,
    requireApproval: false,
    resume: { startAt: 2, outline, text: "", chapterId: chapter.id },
  });
}

/**
 * 断点续跑。
 *
 * 靠 steps 表算出"最后一次成功到哪一步"，再决定从哪继续：
 *   outline 缺失或被判失败 → 从章纲重来
 *   draft 未完成           → 重新生成正文（部分内容会被覆盖，但它已落盘、可读）
 *   verify 未完成          → 用已落盘的正文直接验收
 *   全部完成               → 只重算决策，必要时补 revise
 *
 * 注意：resume 不会创建新的 run，它沿用原来的 runId，所以 trace 是连续的。
 */
export async function resumeRun(
  runId: string,
  emit: Emit,
  opts: { signal?: AbortSignal } = {},
): Promise<GenerateChapterResult> {
  const db = getDb();
  const run = db
    .prepare("SELECT id, input, status FROM runs WHERE id = ?")
    .get(runId) as { id: string; input: string; status: string } | undefined;
  if (!run) throw new Error(`run ${runId} 不存在`);

  // 门禁优先：等待批准的 run 只能走 /api/approve，不能靠 resume 绕过去
  if (run.status === "awaiting-approval") {
    throw new Error("该任务正在等待章纲批准，请先在界面上批准（或改用「跳过批准」重新生成）");
  }

  const project = getOrCreateDefaultProject();
  const input = (() => {
    try {
      return JSON.parse(run.input) as { idx?: number; brief?: string; intent?: unknown };
    } catch {
      return {} as { idx?: number; brief?: string; intent?: unknown };
    }
  })();

  const idx = Number(input.idx ?? nextChapterIdx(project.id));
  const intent = ChapterIntentSchema.parse(input.intent ?? {});
  const cfg = loadModelConfig();
  const manifest = loadManifest();

  const steps = db
    .prepare("SELECT name, status FROM steps WHERE run_id = ? ORDER BY seq")
    .all(runId) as { name: string; status: string }[];
  const done = new Set(steps.filter((s) => s.status === "done").map((s) => s.name));

  const chapter = db
    .prepare("SELECT * FROM chapters WHERE project_id = ? AND idx = ?")
    .get(project.id, idx) as ChapterRow | undefined;

  let outline = done.has("outline") ? parseOutline(chapter?.outline) : undefined;

  // 正文里的部分内容不足以支撑验收，所以 verify 必须在 draft 之后
  const hasDraft = done.has("draft");
  const startAt: 1 | 2 | 3 | 4 = !outline
    ? 1
    : !hasDraft
      ? 2
      : !done.has("verify")
        ? 3
        : 4;

  const text = startAt >= 3 ? (chapter?.content ?? "") : "";
  const chapterId = chapter?.id ?? "";

  db.prepare("UPDATE runs SET status = 'running', error = NULL, updated_at = ? WHERE id = ?").run(
    nowIso(),
    runId,
  );

  // 语义要准：startAt=4 且 revise 已完成 → 其实无事可做，只是结算与重算决策，不是"从 revise 开始"
  const fromStep =
    startAt === 1
      ? "outline"
      : startAt === 2
        ? "draft"
        : startAt === 3
          ? "verify"
          : stepDone(runId, "revise")
            ? "settle"
            : "revise";

  emit({ type: "resumed", runId, fromStep, chapterIdx: idx });

  return runPipeline({
    runId,
    cfg,
    manifest,
    project,
    idx,
    brief: input.brief ?? "",
    intent,
    budget: 12_000,
    emit,
    signal: opts.signal,
    resume: { startAt, outline, text, chapterId },
  });
}
