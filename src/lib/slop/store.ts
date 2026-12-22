import crypto from "node:crypto";
import {
  getDb,
  getSetting,
  newId,
  nowIso,
  setSetting,
  withTransaction,
  type SlopFeedRow,
  type SlopRuleVersionRow,
} from "../db";
import { BUILTIN_SLOP_FEEDS } from "./builtin";
import {
  detectModelFamily,
  parseMarkdownFeedToPack,
  sanitizeRulePack,
  type FeedFormat,
  type ModelFamily,
  type SlopRulePack,
} from "./schema";

/**
 * De-Slop 规则源订阅与时间戳版本仓库（SQLite 持久化）。
 *
 * 工程铁律：
 *   1. 写作运行时 100% 只读本地 SQLite 活跃版本，绝不发起实时网络请求；
 *   2. 外部 Feed 拉取失败/404/超时/格式破坏时，只记 last_error，不覆盖已有活跃版本；
 *   3. 每次内容变化写入新时间戳快照，支持一键回滚到任意历史版本。
 */

function sha256(text: string): string {
  return crypto.createHash("sha256").update(text).digest("hex").slice(0, 24);
}

/** 幂等写入内置小说 De-Slop 基线包（首次启动自动落库，不覆盖用户手动禁用态）。 */
export function ensureBuiltinSlopFeeds(): void {
  withTransaction(() => {
    const db = getDb();
    const ts = nowIso();

    for (const spec of BUILTIN_SLOP_FEEDS) {
      const existing = db
        .prepare("SELECT id FROM slop_feeds WHERE id = ?")
        .get(spec.id) as { id: string } | undefined;

      if (!existing) {
        db.prepare(
          `INSERT INTO slop_feeds
            (id, name, url, format, model_family, domain, is_builtin, enabled, etag, last_fetched_at, last_status, last_error, created_at, updated_at)
           VALUES (?, ?, '', 'json-pack', ?, ?, 1, 1, '', ?, 'ok', NULL, ?, ?)`,
        ).run(spec.id, spec.name, spec.pack.modelFamily, spec.pack.domain, ts, ts, ts);
      }

      const payload = JSON.stringify(spec.pack);
      const hash = sha256(payload);
      const hasSame = db
        .prepare("SELECT id FROM slop_rule_versions WHERE feed_id = ? AND content_hash = ? LIMIT 1")
        .get(spec.id, hash) as { id: string } | undefined;

      if (!hasSame) {
        const hasAnyActive = db
          .prepare("SELECT 1 FROM slop_rule_versions WHERE feed_id = ? AND is_active = 1 LIMIT 1")
          .get(spec.id);
        if (hasAnyActive) {
          db.prepare("UPDATE slop_rule_versions SET is_active = 0 WHERE feed_id = ?").run(spec.id);
        }
        db.prepare(
          `INSERT INTO slop_rule_versions (id, feed_id, version_ts, content_hash, payload, is_active, created_at)
           VALUES (?, ?, ?, ?, ?, 1, ?)`,
        ).run(newId("slopv"), spec.id, ts, hash, payload, ts);
      }
    }
  });
}

export type SlopFeedWithVersions = {
  id: string;
  name: string;
  url: string;
  format: FeedFormat;
  modelFamily: ModelFamily;
  domain: "fiction" | "general";
  isBuiltin: boolean;
  enabled: boolean;
  lastFetchedAt: string | null;
  lastStatus: string;
  lastError: string | null;
  versions: Array<{
    id: string;
    versionTs: string;
    contentHash: string;
    isActive: boolean;
    lexicalCount: number;
    patternCount: number;
  }>;
};

export function listSlopFeeds(): SlopFeedWithVersions[] {
  ensureBuiltinSlopFeeds();
  const db = getDb();
  const feeds = db
    .prepare("SELECT * FROM slop_feeds ORDER BY is_builtin DESC, created_at DESC")
    .all() as SlopFeedRow[];

  return feeds.map((f) => {
    const versions = db
      .prepare(
        `SELECT * FROM slop_rule_versions WHERE feed_id = ? ORDER BY version_ts DESC LIMIT 20`,
      )
      .all(f.id) as SlopRuleVersionRow[];

    return {
      id: f.id,
      name: f.name,
      url: f.url,
      format: f.format,
      modelFamily: f.model_family as ModelFamily,
      domain: f.domain,
      isBuiltin: f.is_builtin === 1,
      enabled: f.enabled === 1,
      lastFetchedAt: f.last_fetched_at,
      lastStatus: f.last_status,
      lastError: f.last_error,
      versions: versions.map((v) => {
        let lexicalCount = 0;
        let patternCount = 0;
        try {
          const p = JSON.parse(v.payload) as SlopRulePack;
          lexicalCount = p.lexical?.length ?? 0;
          patternCount = p.patterns?.length ?? 0;
        } catch {
          // ignore
        }
        return {
          id: v.id,
          versionTs: v.version_ts,
          contentHash: v.content_hash,
          isActive: v.is_active === 1,
          lexicalCount,
          patternCount,
        };
      }),
    };
  });
}

export function registerSlopFeed(args: {
  name: string;
  url: string;
  format: FeedFormat;
  modelFamily: ModelFamily;
  domain?: "fiction" | "general";
}): string {
  ensureBuiltinSlopFeeds();
  const parsedUrl = new URL(args.url);
  if (parsedUrl.protocol !== "http:" && parsedUrl.protocol !== "https:") {
    throw new Error("订阅源 URL 必须是 http(s) 地址");
  }

  const id = newId("sfeed");
  const ts = nowIso();
  getDb()
    .prepare(
      `INSERT INTO slop_feeds
        (id, name, url, format, model_family, domain, is_builtin, enabled, etag, last_fetched_at, last_status, last_error, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, 0, 1, '', NULL, 'idle', NULL, ?, ?)`,
    )
    .run(id, args.name.trim(), args.url.trim(), args.format, args.modelFamily, args.domain ?? "fiction", ts, ts);
  return id;
}

export function setSlopFeedEnabled(feedId: string, enabled: boolean): boolean {
  const res = getDb()
    .prepare("UPDATE slop_feeds SET enabled = ?, updated_at = ? WHERE id = ?")
    .run(enabled ? 1 : 0, nowIso(), feedId);
  return Number(res.changes) > 0;
}

export function deleteSlopFeed(feedId: string): boolean {
  return withTransaction(() => {
    const db = getDb();
    const row = db
      .prepare("SELECT is_builtin FROM slop_feeds WHERE id = ?")
      .get(feedId) as { is_builtin: number } | undefined;
    if (!row) return false;
    if (row.is_builtin === 1) {
      throw new Error("内置基线源不可删除，如需关闭请点击「禁用」");
    }
    db.prepare("DELETE FROM slop_rule_versions WHERE feed_id = ?").run(feedId);
    db.prepare("DELETE FROM slop_feeds WHERE id = ?").run(feedId);
    return true;
  });
}

export function activateSlopVersion(feedId: string, versionId: string): boolean {
  return withTransaction(() => {
    const db = getDb();
    const exists = db
      .prepare("SELECT id FROM slop_rule_versions WHERE id = ? AND feed_id = ?")
      .get(versionId, feedId);
    if (!exists) return false;
    db.prepare("UPDATE slop_rule_versions SET is_active = 0 WHERE feed_id = ?").run(feedId);
    db.prepare("UPDATE slop_rule_versions SET is_active = 1 WHERE id = ?").run(versionId);
    return true;
  });
}

export type SyncFeedResult = {
  feedId: string;
  status: "updated" | "not-modified" | "fallback";
  versionId?: string;
  versionTs?: string;
  rejectedPatterns: string[];
  error?: string;
};

/**
 * 同步单个外部 Feed（例如 GitHub Raw JSON / Markdown）。
 *
 * 失败容灾：任意网络/解析错误都不会清空已有历史版本，只记 last_error 并返回 fallback 状态。
 */
export async function syncSlopFeed(
  feedId: string,
  opts: {
    fetchImpl?: typeof fetch;
    timeoutMs?: number;
  } = {},
): Promise<SyncFeedResult> {
  ensureBuiltinSlopFeeds();
  const db = getDb();
  const feed = db
    .prepare("SELECT * FROM slop_feeds WHERE id = ?")
    .get(feedId) as SlopFeedRow | undefined;

  if (!feed) throw new Error(`规则源不存在：${feedId}`);
  if (!feed.url) {
    return { feedId, status: "not-modified", rejectedPatterns: [] };
  }

  const doFetch = opts.fetchImpl ?? fetch;
  const ts = nowIso();

  try {
    const headers: Record<string, string> = {
      accept: "application/json, text/plain, text/markdown;q=0.9",
    };
    if (feed.etag) headers["if-none-match"] = feed.etag;

    const res = await doFetch(feed.url, {
      method: "GET",
      headers,
      signal: AbortSignal.timeout(opts.timeoutMs ?? 12_000),
    });

    if (res.status === 304) {
      db.prepare(
        `UPDATE slop_feeds SET last_fetched_at = ?, last_status = 'not-modified', last_error = NULL, updated_at = ?
         WHERE id = ?`,
      ).run(ts, ts, feed.id);
      return { feedId, status: "not-modified", rejectedPatterns: [] };
    }

    if (!res.ok) {
      throw new Error(`远端返回 HTTP ${res.status}`);
    }

    const rawBody = await res.text();
    const rawPack =
      feed.format === "json-pack"
        ? JSON.parse(rawBody)
        : parseMarkdownFeedToPack(rawBody, {
            name: feed.name,
            modelFamily: feed.model_family as ModelFamily,
            domain: feed.domain,
          });

    const { pack, rejectedPatterns } = sanitizeRulePack(rawPack);
    const payload = JSON.stringify(pack);
    const hash = sha256(payload);
    const nextEtag = res.headers.get("etag") ?? feed.etag;

    return withTransaction(() => {
      const latest = db
        .prepare(
          `SELECT id, version_ts, content_hash FROM slop_rule_versions
           WHERE feed_id = ? ORDER BY version_ts DESC LIMIT 1`,
        )
        .get(feed.id) as { id: string; version_ts: string; content_hash: string } | undefined;

      if (latest && latest.content_hash === hash) {
        db.prepare(
          `UPDATE slop_feeds
           SET etag = ?, last_fetched_at = ?, last_status = 'not-modified', last_error = NULL, updated_at = ?
           WHERE id = ?`,
        ).run(nextEtag, ts, ts, feed.id);
        return {
          feedId,
          status: "not-modified" as const,
          versionId: latest.id,
          versionTs: latest.version_ts,
          rejectedPatterns,
        };
      }

      const verId = newId("slopv");
      db.prepare("UPDATE slop_rule_versions SET is_active = 0 WHERE feed_id = ?").run(feed.id);
      db.prepare(
        `INSERT INTO slop_rule_versions (id, feed_id, version_ts, content_hash, payload, is_active, created_at)
         VALUES (?, ?, ?, ?, ?, 1, ?)`,
      ).run(verId, feed.id, ts, hash, payload, ts);

      db.prepare(
        `UPDATE slop_feeds
         SET etag = ?, last_fetched_at = ?, last_status = 'ok', last_error = NULL, updated_at = ?
         WHERE id = ?`,
      ).run(nextEtag, ts, ts, feed.id);

      return {
        feedId,
        status: "updated" as const,
        versionId: verId,
        versionTs: ts,
        rejectedPatterns,
      };
    });
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    db.prepare(
      `UPDATE slop_feeds SET last_fetched_at = ?, last_status = 'error', last_error = ?, updated_at = ?
       WHERE id = ?`,
    ).run(ts, message.slice(0, 400), ts, feed.id);

    const active = db
      .prepare(
        `SELECT id, version_ts FROM slop_rule_versions
         WHERE feed_id = ? ORDER BY is_active DESC, version_ts DESC LIMIT 1`,
      )
      .get(feed.id) as { id: string; version_ts: string } | undefined;

    return {
      feedId,
      status: "fallback",
      versionId: active?.id,
      versionTs: active?.version_ts,
      rejectedPatterns: [],
      error: message,
    };
  }
}

/**
 * 加载当前生成模型对应的全部活跃 De-Slop 规则包（纯本地 SQLite，零网络阻塞）。
 *
 * 自动叠加：generic（通用包） + 当前模型家族包（deepseek / claude / gpt / gemini / qwen）。
 */
export function resolveActiveSlopPacks(modelName: string): {
  modelFamily: ModelFamily;
  packs: Array<{ feedId: string; versionTs: string; pack: SlopRulePack }>;
} {
  ensureBuiltinSlopFeeds();
  const db = getDb();
  const family = detectModelFamily(modelName);
  const targetFamilies = family === "generic" ? ["generic"] : ["generic", family];

  const placeholders = targetFamilies.map(() => "?").join(", ");
  const feeds = db
    .prepare(
      `SELECT id FROM slop_feeds
       WHERE enabled = 1 AND model_family IN (${placeholders})
       ORDER BY is_builtin DESC, created_at ASC`,
    )
    .all(...targetFamilies) as { id: string }[];

  const packs: Array<{ feedId: string; versionTs: string; pack: SlopRulePack }> = [];
  for (const f of feeds) {
    // 优先取 is_active=1，兜底取时间戳最新的有效历史版本
    const ver = db
      .prepare(
        `SELECT version_ts, payload FROM slop_rule_versions
         WHERE feed_id = ? ORDER BY is_active DESC, version_ts DESC LIMIT 1`,
      )
      .get(f.id) as { version_ts: string; payload: string } | undefined;
    if (!ver) continue;
    try {
      const { pack } = sanitizeRulePack(JSON.parse(ver.payload));
      packs.push({ feedId: f.id, versionTs: ver.version_ts, pack });
    } catch {
      // 跳过损坏快照，不影响其他规则包
    }
  }

  return { modelFamily: family, packs };
}

// ── 项目级白名单（防止误杀本书正常专名或作者故意使用的词）────────────────

function whitelistKey(projectId: string): string {
  return `slop.whitelist.${projectId}`;
}

export function getSlopWhitelist(projectId: string): string[] {
  const raw = getSetting(whitelistKey(projectId));
  if (!raw) return [];
  try {
    const arr = JSON.parse(raw);
    return Array.isArray(arr) ? arr.map((x) => String(x).trim()).filter(Boolean) : [];
  } catch {
    return [];
  }
}

export function saveSlopWhitelist(projectId: string, words: string[]): string[] {
  const cleaned = Array.from(new Set(words.map((w) => w.trim()).filter(Boolean))).slice(0, 200);
  setSetting(whitelistKey(projectId), JSON.stringify(cleaned));
  return cleaned;
}
