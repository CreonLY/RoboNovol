import { z } from "zod";
import { loadModelConfig, resolveRoleConfig } from "@/lib/config";
import { getDb, getOrCreateDefaultProject } from "@/lib/db";
import { getActiveProjectStyleProfile } from "@/lib/cards/store";
import { FeedFormatSchema, ModelFamilySchema } from "@/lib/slop/schema";
import { detectSlop } from "@/lib/slop/detector";
import { surgicalPolishText } from "@/lib/slop/polisher";
import {
  activateSlopVersion,
  deleteSlopFeed,
  getSlopWhitelist,
  listSlopFeeds,
  registerSlopFeed,
  resolveActiveSlopPacks,
  saveSlopWhitelist,
  setSlopFeedEnabled,
  syncSlopFeed,
} from "@/lib/slop/store";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

const BodySchema = z.discriminatedUnion("action", [
  z.object({
    action: z.literal("add-feed"),
    name: z.string().min(1).max(60),
    url: z.string().url("请填写合法的 http(s) 地址"),
    format: FeedFormatSchema.default("json-pack"),
    modelFamily: ModelFamilySchema.default("generic"),
    domain: z.enum(["fiction", "general"]).default("fiction"),
  }),
  z.object({
    action: z.literal("sync-feed"),
    feedId: z.string().min(1),
  }),
  z.object({
    action: z.literal("toggle-feed"),
    feedId: z.string().min(1),
    enabled: z.boolean(),
  }),
  z.object({
    action: z.literal("delete-feed"),
    feedId: z.string().min(1),
  }),
  z.object({
    action: z.literal("activate-version"),
    feedId: z.string().min(1),
    versionId: z.string().min(1),
  }),
  z.object({
    action: z.literal("save-whitelist"),
    words: z.array(z.string().max(40)).max(200),
  }),
  z.object({
    action: z.literal("scan-text"),
    text: z.string().min(1).max(100_000),
  }),
  z.object({
    action: z.literal("polish-text"),
    text: z.string().min(20, "正文过短，无需润色").max(100_000),
    chapterIdx: z.number().int().min(1).optional(),
  }),
]);

function snapshot() {
  const project = getOrCreateDefaultProject();
  const cfg = loadModelConfig();
  const draftModel = resolveRoleConfig(cfg, "draft").model;
  const polishModel = resolveRoleConfig(cfg, "polish").model;
  const active = resolveActiveSlopPacks(draftModel);

  return {
    feeds: listSlopFeeds(),
    whitelist: getSlopWhitelist(project.id),
    draftModel,
    polishModel,
    activeFamily: active.modelFamily,
    activePacks: active.packs.map((p) => ({
      feedId: p.feedId,
      name: p.pack.name,
      modelFamily: p.pack.modelFamily,
      versionTs: p.versionTs,
      lexicalCount: p.pack.lexical.length,
      patternCount: p.pack.patterns.length,
    })),
  };
}

function buildScanInputs(projectId: string, chapterIdx?: number) {
  const db = getDb();
  const cfg = loadModelConfig();
  const draftModel = resolveRoleConfig(cfg, "draft").model;
  const active = resolveActiveSlopPacks(draftModel);
  const packs = active.packs.map((p) => p.pack);
  const whitelist = getSlopWhitelist(projectId);
  const styleProfile = getActiveProjectStyleProfile(projectId);

  const characterNames = (
    db.prepare("SELECT name FROM characters WHERE project_id = ?").all(projectId) as {
      name: string;
    }[]
  ).map((c) => c.name);
  const threadTitles = (
    db.prepare("SELECT title FROM threads WHERE project_id = ?").all(projectId) as {
      title: string;
    }[]
  ).map((t) => t.title);

  const recentChapterTexts = (
    chapterIdx
      ? (db
          .prepare(
            `SELECT content FROM chapters
             WHERE project_id = ? AND idx < ? AND length(content) > 100
             ORDER BY idx DESC LIMIT 5`,
          )
          .all(projectId, chapterIdx) as { content: string }[])
      : (db
          .prepare(
            `SELECT content FROM chapters
             WHERE project_id = ? AND length(content) > 100
             ORDER BY idx DESC LIMIT 5`,
          )
          .all(projectId) as { content: string }[])
  )
    .map((r) => r.content)
    .reverse();

  return {
    cfg,
    packs,
    whitelist,
    extraBanned: styleProfile?.effectiveBanned,
    characterNames,
    protectedTerms: [...characterNames, ...threadTitles],
    recentChapterTexts,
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
    if (body.action === "add-feed") {
      const feedId = registerSlopFeed({
        name: body.name,
        url: body.url,
        format: body.format,
        modelFamily: body.modelFamily,
        domain: body.domain,
      });
      const sync = await syncSlopFeed(feedId);
      return Response.json({ ok: true, feedId, sync, snapshot: snapshot() });
    }

    if (body.action === "sync-feed") {
      const sync = await syncSlopFeed(body.feedId);
      return Response.json({ ok: true, sync, snapshot: snapshot() });
    }

    if (body.action === "toggle-feed") {
      const ok = setSlopFeedEnabled(body.feedId, body.enabled);
      if (!ok) return Response.json({ error: "规则源不存在" }, { status: 404 });
      return Response.json({ ok: true, snapshot: snapshot() });
    }

    if (body.action === "delete-feed") {
      const ok = deleteSlopFeed(body.feedId);
      if (!ok) return Response.json({ error: "规则源不存在" }, { status: 404 });
      return Response.json({ ok: true, snapshot: snapshot() });
    }

    if (body.action === "activate-version") {
      const ok = activateSlopVersion(body.feedId, body.versionId);
      if (!ok) return Response.json({ error: "指定版本不存在" }, { status: 404 });
      return Response.json({ ok: true, snapshot: snapshot() });
    }

    if (body.action === "save-whitelist") {
      const saved = saveSlopWhitelist(project.id, body.words);
      return Response.json({ ok: true, whitelist: saved, snapshot: snapshot() });
    }

    if (body.action === "scan-text") {
      const inp = buildScanInputs(project.id);
      const report = detectSlop({
        text: body.text,
        packs: inp.packs,
        extraBanned: inp.extraBanned,
        whitelist: inp.whitelist,
        recentChapterTexts: inp.recentChapterTexts,
        protectedTerms: inp.protectedTerms,
      });
      return Response.json({ ok: true, report });
    }

    // polish-text：手动一键去味润色
    const inp = buildScanInputs(project.id, body.chapterIdx);
    const report = detectSlop({
      text: body.text,
      packs: inp.packs,
      extraBanned: inp.extraBanned,
      whitelist: inp.whitelist,
      recentChapterTexts: inp.recentChapterTexts,
      protectedTerms: inp.protectedTerms,
    });
    if (report.dirtyParagraphs.length === 0) {
      return Response.json({
        ok: true,
        text: body.text,
        replaced: 0,
        rolledBack: [],
        beforeScore: report.score,
        afterScore: report.score,
        model: resolveRoleConfig(inp.cfg, "polish").model,
        report,
      });
    }

    const res = await surgicalPolishText({
      cfg: inp.cfg,
      text: body.text,
      report,
      characterNames: inp.characterNames,
      packs: inp.packs,
      extraBanned: inp.extraBanned,
      whitelist: inp.whitelist,
      recentChapterTexts: inp.recentChapterTexts,
      protectedTerms: inp.protectedTerms,
    });

    return Response.json({ ok: true, ...res, report });
  } catch (err) {
    return Response.json(
      { error: err instanceof Error ? err.message : String(err) },
      { status: 500 },
    );
  }
}
