import { z } from "zod";
import { getDb, getOrCreateDefaultProject, nowIso, type ProjectRow } from "../db";
import { loadConstitution } from "../agent/prompts";
import { callStructured, type ChatMessage } from "../llm/gateway";
import type { ModelConfig } from "../config";
import { resolveRoleConfig } from "../config";
import fs from "node:fs";
import path from "node:path";

/**
 * 阶段 1/2：Story Bible 与卷级骨架。
 *
 * 交互形态是"对话驱动、结构落盘"（见 design.md D1）：
 *   对话框是输入通道，Bible 才是状态。每轮访谈都要产出一份**完整的** Bible 草案，
 *   而不是只回一句话——这样中途关掉页面也不会丢。
 */

function readSkill(rel: string): string {
  return fs.readFileSync(path.join(process.cwd(), "src", "skills", rel), "utf-8").trim();
}

export const BibleDraftSchema = z.object({
  title: z.string().min(1).max(40),
  genre: z.string().max(40).default(""),
  premise: z.string().max(3000).default(""),
  theme: z.string().max(800).default(""),
  readingExperience: z.string().max(800).default(""),
  highlights: z.array(z.string().min(4).max(120)).max(6).default([]),
  mainCharacters: z
    .array(
      z.object({
        name: z.string().min(1).max(20),
        role: z.string().max(20).default("配角"),
        goal: z.string().max(240).default(""),
        knows: z.array(z.string().max(160)).max(10).default([]),
        doesntKnow: z.array(z.string().max(160)).max(10).default([]),
        constraints: z.array(z.string().max(160)).max(10).default([]),
      }),
    )
    .max(6)
    .default([]),
});

export type BibleDraft = z.infer<typeof BibleDraftSchema>;

export const InterviewReplySchema = z.object({
  reply: z.string().min(4).max(1500),
  bible: BibleDraftSchema,
  missing: z.array(z.string().max(20)).max(8).default([]),
  readyToConfirm: z.boolean().default(false),
});

export const VolumeOutlineSchema = z.object({
  totalChapters: z.number().int().min(6).max(400),
  arcs: z
    .array(
      z.object({
        title: z.string().min(2).max(24),
        goal: z.string().min(4).max(240),
        keyEvents: z.array(z.string().min(4).max(120)).min(2).max(8),
        opensThreads: z.array(z.string().min(2).max(20)).max(4).default([]),
        estimatedChapters: z.number().int().min(3).max(80),
      }),
    )
    .min(1)
    .max(12),
  notes: z.string().max(800).default(""),
});

export type VolumeOutline = z.infer<typeof VolumeOutlineSchema>;

export type BibleChatMessage = {
  role: "user" | "assistant";
  content: string;
  at?: string;
};

const MAX_PERSISTED_CHAT = 60;

export function loadBibleChat(project: ProjectRow): BibleChatMessage[] {
  try {
    const parsed = JSON.parse(project.bible_chat || "[]") as unknown;
    if (!Array.isArray(parsed)) return [];
    return parsed
      .filter(
        (m): m is BibleChatMessage =>
          Boolean(m) &&
          typeof m === "object" &&
          ((m as BibleChatMessage).role === "user" || (m as BibleChatMessage).role === "assistant") &&
          typeof (m as BibleChatMessage).content === "string",
      )
      .slice(-MAX_PERSISTED_CHAT);
  } catch {
    return [];
  }
}

export function saveBibleChat(projectId: string, messages: BibleChatMessage[]): void {
  const trimmed = messages.slice(-MAX_PERSISTED_CHAT);
  getDb()
    .prepare("UPDATE projects SET bible_chat = ?, updated_at = ? WHERE id = ?")
    .run(JSON.stringify(trimmed), nowIso(), projectId);
}

// ── 持久化 ────────────────────────────────────────────────────────────

export function loadBible(project: ProjectRow): BibleDraft {
  // 优先读访谈工作副本（含角色草案）；没有则用已确认字段拼一份
  try {
    const draft = BibleDraftSchema.safeParse(JSON.parse(project.bible_draft));
    if (draft.success && project.bible_draft !== "{}") return draft.data;
  } catch {
    // 落到下面的兜底
  }

  const parse = <T,>(raw: string, fallback: T): T => {
    try {
      return JSON.parse(raw) as T;
    } catch {
      return fallback;
    }
  };
  return BibleDraftSchema.parse({
    title: project.title || "未命名作品",
    genre: project.genre,
    premise: project.premise,
    theme: project.theme,
    readingExperience: project.reading_experience,
    highlights: parse<string[]>(project.highlights, []),
    mainCharacters: [],
  });
}

/**
 * 只写工作副本，**不碰正式字段**。
 *
 * 真实踩过：访谈第一轮就把 projects.premise 覆盖成了模型的一句话摘要，
 * 作者原本写的大段设定直接没了。草稿和已发布必须是两套存储——
 * 只有"确认"这个显式动作才可以写正式字段。
 */
export function saveBibleDraft(projectId: string, bible: BibleDraft): void {
  getDb()
    .prepare(
      `UPDATE projects SET bible_draft = ?, bible_status = 'draft', updated_at = ? WHERE id = ?`,
    )
    .run(JSON.stringify(bible), nowIso(), projectId);
}

/** 确认：把草稿写进正式字段 + 角色落库（已有角色只填空，不覆盖）。 */
export function confirmBible(projectId: string, bible: BibleDraft): void {
  const db = getDb();
  db.prepare(
    `UPDATE projects
     SET title = ?, genre = ?, premise = ?, theme = ?, reading_experience = ?,
         highlights = ?, bible_status = 'confirmed', updated_at = ?
     WHERE id = ?`,
  ).run(
    bible.title,
    bible.genre,
    bible.premise,
    bible.theme,
    bible.readingExperience,
    JSON.stringify(bible.highlights),
    nowIso(),
    projectId,
  );

  const existing = db
    .prepare("SELECT id, name, goal, knows, doesnt_know, constraints FROM characters WHERE project_id = ?")
    .all(projectId) as {
    id: string;
    name: string;
    goal: string;
    knows: string;
    doesnt_know: string;
    constraints: string;
  }[];
  const byName = new Map(existing.map((c) => [c.name, c]));

  for (const c of bible.mainCharacters) {
    const row = byName.get(c.name);
    if (row) {
      // 已有角色只"填空"，不覆盖——他可能已经在正文里活了几十章，
      // 用一份刚谈出来的 Bible 覆盖他的已知/目标，等于把记忆清零。
      db.prepare(
        `UPDATE characters
         SET role = CASE WHEN role = '' THEN ? ELSE role END,
             goal = CASE WHEN goal = '' THEN ? ELSE goal END,
             knows = CASE WHEN knows = '[]' THEN ? ELSE knows END,
             doesnt_know = CASE WHEN doesnt_know = '[]' THEN ? ELSE doesnt_know END,
             constraints = CASE WHEN constraints = '[]' THEN ? ELSE constraints END,
             updated_at = ?
         WHERE id = ?`,
      ).run(
        c.role,
        c.goal,
        JSON.stringify(c.knows),
        JSON.stringify(c.doesntKnow),
        JSON.stringify(c.constraints),
        nowIso(),
        row.id,
      );
    } else {
      db.prepare(
        `INSERT INTO characters (id, project_id, name, role, goal, knows, doesnt_know, constraints, state, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, '{}', ?)`,
      ).run(
        `c_${crypto.randomUUID().replace(/-/g, "").slice(0, 12)}`,
        projectId,
        c.name,
        c.role,
        c.goal,
        JSON.stringify(c.knows),
        JSON.stringify(c.doesntKnow),
        JSON.stringify(c.constraints),
        nowIso(),
      );
    }
  }

  db.prepare("UPDATE projects SET bible_status = 'confirmed', updated_at = ? WHERE id = ?").run(
    nowIso(),
    projectId,
  );
}

export function loadVolumes(project: ProjectRow): VolumeOutline | null {
  try {
    const parsed = JSON.parse(project.volume_outline);
    const r = VolumeOutlineSchema.safeParse(parsed);
    return r.success ? r.data : null;
  } catch {
    return null;
  }
}

export function saveVolumes(projectId: string, outline: VolumeOutline, confirmed: boolean): void {
  getDb()
    .prepare(
      `UPDATE projects SET volume_outline = ?, volume_status = ?, updated_at = ? WHERE id = ?`,
    )
    .run(JSON.stringify(outline), confirmed ? "confirmed" : "draft", nowIso(), projectId);
}

// ── 模型调用 ──────────────────────────────────────────────────────────

export function buildInterviewUserPrompt(args: {
  history: { role: "user" | "assistant"; content: string }[];
  current: BibleDraft;
  message: string;
  attachment?: { filename: string; content: string };
}): string {
  const parts: string[] = [
    "## 当前 Bible 草案",
    JSON.stringify(args.current, null, 2),
  ];

  const recent = args.history.slice(-20);
  if (recent.length > 0) {
    parts.push(
      "",
      "## 已聊过的内容",
      ...recent.map((h) => `${h.role === "user" ? "作者" : "你"}：${h.content}`),
    );
  }

  if (args.attachment && args.attachment.content.trim().length > 0) {
    parts.push(
      "",
      `## 作者上传的提纲文件（${args.attachment.filename}）`,
      "请从这份提纲文本中充分提取书名、题材、核心设定、理念、阅读体验、早期高光锚点和主要角色（含目标/已知/不知道/约束），合并写入下方的完整 Bible 草案，并在回复中总结你提取到的内容以及还缺失的维度。",
      "```text",
      args.attachment.content.trim().slice(0, 30000),
      "```",
    );
  }

  const userMsg =
    args.message.trim() ||
    "请根据我上传的提纲文件梳理并更新完整的 Story Bible 草案，同时指出还有哪些关键设定待补全。";

  parts.push(
    "",
    "## 作者刚说",
    userMsg,
    "",
    "请复述你记下的，问下一个问题，并输出更新后的完整 Bible 草案。",
  );

  return parts.join("\n");
}

export async function interviewTurn(args: {
  cfg: ModelConfig;
  history: { role: "user" | "assistant"; content: string }[];
  current: BibleDraft;
  message: string;
  attachment?: { filename: string; content: string };
  signal?: AbortSignal;
}): Promise<z.infer<typeof InterviewReplySchema>> {
  const messages: ChatMessage[] = [
    {
      role: "system",
      content: `${loadConstitution()}\n\n---\n\n${readSkill("interview/SKILL.md")}`,
    },
    {
      role: "user",
      content: buildInterviewUserPrompt(args),
    },
  ];

  const res = await callStructured({
    cfg: resolveRoleConfig(args.cfg, "bible"),
    messages,
    schema: InterviewReplySchema,
    jsonMode: args.cfg.jsonMode,
    signal: args.signal,
  });
  return res.data;
}

export async function buildVolumeOutline(args: {
  cfg: ModelConfig;
  bible: BibleDraft;
  signal?: AbortSignal;
}): Promise<VolumeOutline> {
  const messages: ChatMessage[] = [
    {
      role: "system",
      content: `${loadConstitution()}\n\n---\n\n${readSkill("volume-outline/SKILL.md")}`,
    },
    {
      role: "user",
      content: [
        "## Story Bible（已确认）",
        JSON.stringify(args.bible, null, 2),
        "",
        "请给出卷级骨架：总章数、每卷的核心冲突与关键事件。",
      ].join("\n"),
    },
  ];

  const res = await callStructured({
    cfg: resolveRoleConfig(args.cfg, "volumes"),
    messages,
    schema: VolumeOutlineSchema,
    jsonMode: args.cfg.jsonMode,
    signal: args.signal,
  });
  return res.data;
}

export function currentProject(): ProjectRow {
  return getOrCreateDefaultProject();
}
