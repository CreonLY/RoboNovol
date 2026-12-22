import { z } from "zod";
import { loadModelConfig } from "@/lib/config";
import { getDb, getOrCreateDefaultProject, type ProjectCardRow } from "@/lib/db";
import { loadManifest, resolveEffectiveConstraints } from "@/lib/project/manifest";
import {
  CustomBenchmarkInputSchema,
  DEFAULT_STYLE_BENCHMARKS,
  StyleCardSchema,
} from "@/lib/cards/schema";
import {
  CardSecurityError,
  bindProjectCard,
  deleteCard,
  getActiveProjectStructureCards,
  getActiveProjectStyleProfile,
  listCards,
  saveCard,
  syncCardsFromDisk,
  unbindProjectCard,
} from "@/lib/cards/store";
import { compileStyleCardFromText, runStyleBenchmarks } from "@/lib/cards/style-compiler";
import { compileStructureCardFromText } from "@/lib/cards/structure-compiler";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

const CompileCommonSchema = z.object({
  rawText: z.string().min(120, "样文至少需要 120 字").max(2_000_000, "单次上传上限 200 万字"),
  id: z
    .string()
    .min(2)
    .max(48)
    .regex(/^[a-z0-9-]+$/, "卡片 id 只能用小写字母、数字和连字符"),
  version: z
    .string()
    .regex(/^\d+\.\d+\.\d+(?:-[a-z0-9.-]+)?$/i, "版本号需为语义化版本，如 1.0.0"),
  name: z.string().min(1).max(40),
  author: z.string().max(40).optional(),
  description: z.string().max(200).optional(),
  tags: z.array(z.string().min(1).max(20)).max(10).optional(),
  sourceTitle: z.string().max(80).optional(),
  maxWindows: z.number().int().min(1).max(10).optional(),
});

const BodySchema = z.discriminatedUnion("action", [
  CompileCommonSchema.extend({ action: z.literal("compile-style") }),
  CompileCommonSchema.extend({ action: z.literal("compile-structure") }),
  z.object({
    action: z.literal("benchmark"),
    card: StyleCardSchema,
    customBenchmarks: z.array(CustomBenchmarkInputSchema).min(1).max(3).optional(),
  }),
  z.object({
    action: z.literal("save"),
    card: z.unknown(),
    overwrite: z.boolean().optional(),
    external: z.boolean().optional(),
  }),
  z.object({
    action: z.literal("delete"),
    serialNumber: z.string().min(1),
  }),
  z.object({
    action: z.literal("bind"),
    cardSerial: z.string().min(1),
    slot: z.enum(["primary", "secondary"]).optional(),
    weight: z.number().min(0.1).max(1).optional(),
  }),
  z.object({
    action: z.literal("unbind"),
    kind: z.enum(["style", "structure"]),
    slot: z.enum(["primary", "secondary"]).optional(),
  }),
  z.object({ action: z.literal("sync-disk") }),
]);

function snapshot() {
  const db = getDb();
  const project = getOrCreateDefaultProject();
  const bindings = db
    .prepare("SELECT * FROM project_cards WHERE project_id = ? AND enabled = 1")
    .all(project.id) as ProjectCardRow[];

  const activeStyle = getActiveProjectStyleProfile(project.id);
  const activeStructures = getActiveProjectStructureCards(project.id);
  const characterNames = (
    db.prepare("SELECT name FROM characters WHERE project_id = ?").all(project.id) as {
      name: string;
    }[]
  ).map((c) => c.name);

  let mergePreview = null;
  try {
    mergePreview = resolveEffectiveConstraints({
      manifest: loadManifest(),
      structureCards: activeStructures,
      characterNames,
    });
  } catch {
    mergePreview = null;
  }

  return {
    projectId: project.id,
    cards: listCards(),
    bindings: bindings.map((b) => ({
      cardSerial: b.card_serial,
      kind: b.kind,
      slot: b.slot,
      weight: b.weight,
    })),
    activeStyle,
    activeStructures,
    mergePreview,
    defaultBenchmarks: DEFAULT_STYLE_BENCHMARKS,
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

  const body = parsed.data;
  const project = getOrCreateDefaultProject();

  try {
    if (body.action === "compile-style") {
      const cfg = loadModelConfig();
      const result = await compileStyleCardFromText({
        cfg,
        rawText: body.rawText,
        id: body.id,
        version: body.version,
        name: body.name,
        author: body.author,
        description: body.description,
        tags: body.tags,
        sourceTitle: body.sourceTitle,
        maxWindows: body.maxWindows,
      });
      return Response.json({ ok: true, ...result });
    }

    if (body.action === "compile-structure") {
      const cfg = loadModelConfig();
      const result = await compileStructureCardFromText({
        cfg,
        rawText: body.rawText,
        id: body.id,
        version: body.version,
        name: body.name,
        author: body.author,
        description: body.description,
        tags: body.tags,
        sourceTitle: body.sourceTitle,
        maxWindows: body.maxWindows,
      });
      return Response.json({ ok: true, ...result });
    }

    if (body.action === "benchmark") {
      const cfg = loadModelConfig();
      const result = await runStyleBenchmarks({
        cfg,
        card: body.card,
        customBenchmarks: body.customBenchmarks,
      });
      return Response.json({ ok: true, ...result });
    }

    if (body.action === "save") {
      const saved = saveCard(body.card, {
        overwrite: body.overwrite,
        external: body.external,
      });
      return Response.json({ ok: true, ...saved, snapshot: snapshot() });
    }

    if (body.action === "delete") {
      const ok = deleteCard(body.serialNumber);
      if (!ok) return Response.json({ error: "卡片不存在" }, { status: 404 });
      return Response.json({ ok: true, snapshot: snapshot() });
    }

    if (body.action === "bind") {
      const res = bindProjectCard({
        projectId: project.id,
        cardSerial: body.cardSerial,
        slot: body.slot,
        weight: body.weight,
      });
      return Response.json({ ok: true, warnings: res.warnings, snapshot: snapshot() });
    }

    if (body.action === "unbind") {
      unbindProjectCard(project.id, body.kind, body.slot ?? "primary");
      return Response.json({ ok: true, snapshot: snapshot() });
    }

    // sync-disk
    const sync = syncCardsFromDisk();
    return Response.json({ ok: true, ...sync, snapshot: snapshot() });
  } catch (err) {
    if (err instanceof CardSecurityError) {
      return Response.json(
        { error: err.message, issues: err.issues },
        { status: 400 },
      );
    }
    return Response.json(
      { error: err instanceof Error ? err.message : String(err) },
      { status: 500 },
    );
  }
}
