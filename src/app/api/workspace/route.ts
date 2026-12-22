import { z } from "zod";
import { createProject, getOrCreateDefaultProject, setActiveProject } from "@/lib/db";
import {
  getWorkspaceTree,
  loadChapterSnapshot,
  saveActiveChapterCursor,
} from "@/lib/workspace";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

const BodySchema = z.discriminatedUnion("action", [
  z.object({
    action: z.literal("switch-project"),
    projectId: z.string().min(1),
  }),
  z.object({
    action: z.literal("select-chapter"),
    chapterId: z.string().min(1),
  }),
  z.object({
    action: z.literal("new-chapter"),
  }),
  z.object({
    action: z.literal("create-project"),
    title: z.string().min(1).max(80),
    genre: z.string().max(40).optional(),
    premise: z.string().max(2000).optional(),
    manifestPath: z.string().max(200).optional(),
  }),
]);

export async function GET(req: Request) {
  const url = new URL(req.url);
  const chapterId = url.searchParams.get("chapterId");
  const project = getOrCreateDefaultProject();
  const tree = getWorkspaceTree();
  const snapshot = loadChapterSnapshot(project.id, chapterId || undefined);
  return Response.json({ tree, snapshot });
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

  const body = parsed.data;

  try {
    if (body.action === "switch-project") {
      const p = setActiveProject(body.projectId);
      const tree = getWorkspaceTree();
      const snapshot = loadChapterSnapshot(p.id);
      return Response.json({ ok: true, tree, snapshot });
    }

    if (body.action === "select-chapter") {
      const p = getOrCreateDefaultProject();
      saveActiveChapterCursor(p.id, body.chapterId);
      const tree = getWorkspaceTree();
      const snapshot = loadChapterSnapshot(p.id, body.chapterId);
      return Response.json({ ok: true, tree, snapshot });
    }

    if (body.action === "new-chapter") {
      const p = getOrCreateDefaultProject();
      saveActiveChapterCursor(p.id, null);
      const tree = getWorkspaceTree();
      const snapshot = loadChapterSnapshot(p.id, "__new__");
      return Response.json({ ok: true, tree, snapshot });
    }

    // create-project
    const p = createProject({
      title: body.title,
      genre: body.genre,
      premise: body.premise,
      manifestPath: body.manifestPath,
    });
    saveActiveChapterCursor(p.id, null);
    const tree = getWorkspaceTree();
    const snapshot = loadChapterSnapshot(p.id, "__new__");
    return Response.json({ ok: true, tree, snapshot });
  } catch (err) {
    return Response.json(
      { error: err instanceof Error ? err.message : String(err) },
      { status: 500 },
    );
  }
}
