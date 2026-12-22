import { z } from "zod";
import { loadModelConfig } from "@/lib/config";
import {
  BibleDraftSchema,
  buildVolumeOutline,
  confirmBible,
  interviewTurn,
  loadBible,
  loadBibleChat,
  loadVolumes,
  saveBibleChat,
  saveBibleDraft,
  saveVolumes,
  currentProject,
} from "@/lib/story/bible";
import { nowIso } from "@/lib/db";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

const BodySchema = z.discriminatedUnion("action", [
  z.object({
    action: z.literal("chat"),
    message: z.string().max(4000).default(""),
    attachment: z
      .object({
        filename: z.string().min(1).max(160),
        content: z.string().min(1).max(30000),
      })
      .optional(),
    history: z
      .array(
        z.object({
          role: z.enum(["user", "assistant"]),
          content: z.string().max(6000),
        }),
      )
      .max(40)
      .default([]),
  }),
  z.object({ action: z.literal("clear-chat") }),
  z.object({ action: z.literal("save"), bible: BibleDraftSchema }),
  z.object({ action: z.literal("confirm-bible") }),
  z.object({ action: z.literal("generate-volumes") }),
  z.object({ action: z.literal("confirm-volumes") }),
]);

function snapshot() {
  const project = currentProject();
  return {
    status: {
      bible: project.bible_status,
      volumes: project.volume_status,
    },
    bible: loadBible(project),
    volumes: loadVolumes(project),
    chatHistory: loadBibleChat(project),
    project: {
      title: project.title,
      genre: project.genre,
      premise: project.premise,
    },
  };
}

export async function GET() {
  return Response.json(snapshot());
}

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
        error: "参数校验失败",
        issues: parsed.error.issues.map((i) => `${i.path.join(".") || "(root)"}: ${i.message}`),
      },
      { status: 422 },
    );
  }

  const cfg = loadModelConfig();
  const project = currentProject();
  const body = parsed.data;

  try {
    if (body.action === "chat") {
      if (!body.message.trim() && !body.attachment) {
        return Response.json(
          { error: "请输入对话内容或上传提纲文件" },
          { status: 422 },
        );
      }
      const current = loadBible(project);
      const result = await interviewTurn({
        cfg,
        history: body.history,
        current,
        message: body.message,
        attachment: body.attachment,
      });
      // 每轮都落盘：关掉页面不丢 Bible 草案与访谈记录
      saveBibleDraft(project.id, result.bible);
      const userBubble = body.attachment
        ? `📄 [${body.attachment.filename} · ${body.attachment.content.length.toLocaleString()} 字]${body.message.trim() ? `\n${body.message.trim()}` : ""}`
        : body.message.trim();
      const persisted = [
        ...loadBibleChat(project),
        { role: "user" as const, content: userBubble, at: nowIso() },
        { role: "assistant" as const, content: result.reply, at: nowIso() },
      ];
      saveBibleChat(project.id, persisted);
      return Response.json({
        reply: result.reply,
        bible: result.bible,
        missing: result.missing,
        readyToConfirm: result.readyToConfirm,
        chatHistory: persisted,
        status: snapshot().status,
      });
    }

    if (body.action === "clear-chat") {
      saveBibleChat(project.id, []);
      return Response.json({ ok: true, ...snapshot() });
    }

    if (body.action === "save") {
      saveBibleDraft(project.id, body.bible);
      return Response.json({ ok: true, ...snapshot() });
    }

    if (body.action === "confirm-bible") {
      const draft = loadBible(project);
      if (!draft.premise.trim() || draft.mainCharacters.length === 0) {
        return Response.json(
          { error: "至少要有核心设定和一个主要角色才能确认" },
          { status: 409 },
        );
      }
      confirmBible(project.id, draft);
      return Response.json({ ok: true, ...snapshot() });
    }

    if (body.action === "generate-volumes") {
      const bible = loadBible(project);
      if (project.bible_status !== "confirmed") {
        return Response.json({ error: "请先确认 Story Bible" }, { status: 409 });
      }
      const outline = await buildVolumeOutline({ cfg, bible });
      saveVolumes(project.id, outline, false);
      return Response.json({ ok: true, ...snapshot() });
    }

    // confirm-volumes
    const outline = loadVolumes(project);
    if (!outline) return Response.json({ error: "还没有卷纲" }, { status: 409 });
    saveVolumes(project.id, outline, true);
    return Response.json({ ok: true, ...snapshot() });
  } catch (err) {
    return Response.json(
      { error: err instanceof Error ? err.message : String(err) },
      { status: 500 },
    );
  }
}
