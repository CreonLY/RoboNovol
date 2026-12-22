import fs from "node:fs";
import path from "node:path";
import {
  getDb,
  newId,
  nowIso,
  withTransaction,
  type CardRow,
  type ProjectCardRow,
} from "../db";
import {
  AnyCardSchema,
  lintCardSecurity,
  sanitizeExternalStructureCard,
  type AnyCard,
  type SecurityLintIssue,
  type StyleCard,
  type StructureCard,
} from "./schema";

/**
 * 双存储卡片仓库：文件系统 `cards/`（可 diff、可直接分享） + SQLite `cards` 表（UUID + 手动版本索引）。
 *
 * 写入顺序：先校验契约与安全 Lint → 写 DB（事务内占坑校验唯一性）→ 原子写 JSON 文件。
 * 测试隔离：当 NOVELHELPER_CARDS_DIR 或 NOVELHELPER_DATA_DIR 设置时自动写入隔离目录，
 * 绝不污染项目根目录下的 cards/。
 */

export class CardSecurityError extends Error {
  issues: SecurityLintIssue[];
  constructor(issues: SecurityLintIssue[]) {
    super(`卡片未通过安全审计：${issues.map((i) => `${i.field}: ${i.message}`).join("；")}`);
    this.name = "CardSecurityError";
    this.issues = issues;
  }
}

export function cardsRootDir(): string {
  if (process.env.NOVELHELPER_CARDS_DIR) {
    return process.env.NOVELHELPER_CARDS_DIR;
  }
  if (process.env.NOVELHELPER_DATA_DIR) {
    return path.join(process.env.NOVELHELPER_DATA_DIR, "cards");
  }
  return path.join(process.cwd(), "cards");
}

function relativeCardFile(kind: AnyCard["kind"], id: string, version: string): string {
  const folder = kind === "style" ? "styles" : "structures";
  return path.posix.join(folder, `${id}@${version}.json`);
}

function absoluteCardFile(relPath: string): string {
  return path.join(cardsRootDir(), ...relPath.split("/"));
}

function writeCardFileAtomic(relPath: string, card: AnyCard): void {
  const full = absoluteCardFile(relPath);
  fs.mkdirSync(path.dirname(full), { recursive: true });
  const tmp = `${full}.${process.pid}.${Date.now()}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(card, null, 2) + "\n", "utf-8");
  fs.renameSync(tmp, full);
}

export type SaveCardResult<T extends AnyCard = AnyCard> = {
  card: T;
  filePath: string;
  warnings: string[];
};

/**
 * 保存卡片（双写 `cards/` + SQLite）。
 *
 * - 若 `(kind, id, version)` 已存在且 `overwrite !== true`，拒绝覆写（强制作者升级版本号）。
 * - 若 `external === true`，对结构卡执行权限封顶（禁止自带 block）。
 */
export function saveCard<T extends AnyCard>(
  raw: unknown,
  opts: { overwrite?: boolean; external?: boolean } = {},
): SaveCardResult<T> {
  const parsed = AnyCardSchema.safeParse(raw);
  if (!parsed.success) {
    const msg = parsed.error.issues
      .map((i) => `${i.path.join(".") || "(root)"}: ${i.message}`)
      .join("；");
    throw new Error(`卡片契约校验失败：${msg}`);
  }

  let card: AnyCard = parsed.data;
  const warnings: string[] = [];

  if (opts.external && card.kind === "structure") {
    const sanitized = sanitizeExternalStructureCard(card);
    card = sanitized.card;
    warnings.push(...sanitized.warnings);
  }

  const lintIssues = lintCardSecurity(card);
  const errors = lintIssues.filter((i) => i.severity === "error");
  if (errors.length > 0) {
    throw new CardSecurityError(errors);
  }
  for (const w of lintIssues.filter((i) => i.severity === "warn")) {
    warnings.push(`${w.field}: ${w.message}`);
  }

  const ts = nowIso();
  const stamped: AnyCard = {
    ...card,
    createdAt: card.createdAt || ts,
    updatedAt: ts,
  };
  const relPath = relativeCardFile(stamped.kind, stamped.id, stamped.version);

  withTransaction(() => {
    const db = getDb();
    const existingByVer = db
      .prepare("SELECT serial_number, file_path FROM cards WHERE kind = ? AND card_id = ? AND version = ?")
      .get(stamped.kind, stamped.id, stamped.version) as
      | { serial_number: string; file_path: string }
      | undefined;

    if (existingByVer && existingByVer.serial_number !== stamped.serialNumber && !opts.overwrite) {
      throw new Error(
        `卡片 ${stamped.id}@${stamped.version} 已存在（serial=${existingByVer.serial_number}），请递增版本号或显式允许覆盖`,
      );
    }

    if (existingByVer && existingByVer.serial_number !== stamped.serialNumber && opts.overwrite) {
      db.prepare("DELETE FROM cards WHERE serial_number = ?").run(existingByVer.serial_number);
    }

    const payload = JSON.stringify(stamped);
    db.prepare(
      `INSERT INTO cards
        (serial_number, kind, card_id, version, name, author, origin, file_path, payload, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(serial_number) DO UPDATE SET
         card_id = excluded.card_id,
         version = excluded.version,
         name = excluded.name,
         author = excluded.author,
         origin = excluded.origin,
         file_path = excluded.file_path,
         payload = excluded.payload,
         updated_at = excluded.updated_at`,
    ).run(
      stamped.serialNumber,
      stamped.kind,
      stamped.id,
      stamped.version,
      stamped.meta.name,
      stamped.meta.author,
      stamped.meta.origin,
      relPath,
      payload,
      stamped.createdAt,
      stamped.updatedAt,
    );

    writeCardFileAtomic(relPath, stamped);
  });

  return { card: stamped as T, filePath: relPath, warnings };
}

function hydrateCard(row: CardRow): AnyCard | null {
  try {
    const parsed = AnyCardSchema.safeParse(JSON.parse(row.payload));
    return parsed.success ? parsed.data : null;
  } catch {
    return null;
  }
}

export function getCardBySerial(serialNumber: string): AnyCard | null {
  const row = getDb()
    .prepare("SELECT * FROM cards WHERE serial_number = ?")
    .get(serialNumber) as CardRow | undefined;
  return row ? hydrateCard(row) : null;
}

export function getCardByIdVersion(
  kind: AnyCard["kind"],
  id: string,
  version: string,
): AnyCard | null {
  const row = getDb()
    .prepare("SELECT * FROM cards WHERE kind = ? AND card_id = ? AND version = ?")
    .get(kind, id, version) as CardRow | undefined;
  return row ? hydrateCard(row) : null;
}

export function listCards(kind?: AnyCard["kind"]): Array<{
  serialNumber: string;
  kind: AnyCard["kind"];
  id: string;
  version: string;
  name: string;
  author: string;
  origin: string;
  filePath: string;
  updatedAt: string;
  card: AnyCard;
}> {
  const db = getDb();
  const rows = (
    kind
      ? db.prepare("SELECT * FROM cards WHERE kind = ? ORDER BY updated_at DESC").all(kind)
      : db.prepare("SELECT * FROM cards ORDER BY kind, updated_at DESC").all()
  ) as CardRow[];

  const out: Array<{
    serialNumber: string;
    kind: AnyCard["kind"];
    id: string;
    version: string;
    name: string;
    author: string;
    origin: string;
    filePath: string;
    updatedAt: string;
    card: AnyCard;
  }> = [];

  for (const row of rows) {
    const card = hydrateCard(row);
    if (!card) continue;
    out.push({
      serialNumber: row.serial_number,
      kind: row.kind,
      id: row.card_id,
      version: row.version,
      name: row.name,
      author: row.author,
      origin: row.origin,
      filePath: row.file_path,
      updatedAt: row.updated_at,
      card,
    });
  }
  return out;
}

export function deleteCard(serialNumber: string): boolean {
  return withTransaction(() => {
    const db = getDb();
    const row = db
      .prepare("SELECT file_path FROM cards WHERE serial_number = ?")
      .get(serialNumber) as { file_path: string } | undefined;
    if (!row) return false;

    db.prepare("DELETE FROM project_cards WHERE card_serial = ?").run(serialNumber);
    db.prepare("DELETE FROM cards WHERE serial_number = ?").run(serialNumber);

    const full = absoluteCardFile(row.file_path);
    if (fs.existsSync(full)) {
      try {
        fs.unlinkSync(full);
      } catch {
        // 文件已被手动删除时忽略
      }
    }
    return true;
  });
}

/**
 * 从磁盘 `cards/` 同步手放的卡片文件到 SQLite（支持用户直接把同好发来的 JSON 放进目录）。
 * 同步过程同样强制过契约校验与安全 Lint。
 */
export function syncCardsFromDisk(): { synced: number; skipped: string[] } {
  const root = cardsRootDir();
  if (!fs.existsSync(root)) return { synced: 0, skipped: [] };

  let synced = 0;
  const skipped: string[] = [];

  for (const sub of ["styles", "structures"]) {
    const dir = path.join(root, sub);
    if (!fs.existsSync(dir)) continue;
    const files = fs.readdirSync(dir).filter((f) => f.endsWith(".json"));
    for (const f of files) {
      const full = path.join(dir, f);
      try {
        const raw = JSON.parse(fs.readFileSync(full, "utf-8"));
        saveCard(raw, { overwrite: true, external: true });
        synced += 1;
      } catch (err) {
        skipped.push(`${sub}/${f}: ${err instanceof Error ? err.message : String(err)}`);
      }
    }
  }
  return { synced, skipped };
}

// ── 项目挂卡绑定（按 serialNumber 锁版本）───────────────────────────────

export function bindProjectCard(args: {
  projectId: string;
  cardSerial: string;
  slot?: "primary" | "secondary";
  weight?: number;
}): { warnings: string[] } {
  const card = getCardBySerial(args.cardSerial);
  if (!card) throw new Error(`卡片不存在：${args.cardSerial}`);

  const slot = args.slot ?? "primary";
  const weight = args.weight ?? (slot === "primary" ? 0.8 : 0.3);
  if (slot === "primary" && weight < 0.5) {
    throw new Error("主卡权重不得低于 0.5");
  }
  if (slot === "secondary" && (weight < 0.1 || weight > 0.45)) {
    throw new Error("副卡权重必须在 0.1~0.45 之间（只做点缀，避免与主卡冲突）");
  }

  const warnings: string[] = [];

  withTransaction(() => {
    const db = getDb();
    // 检查与同项目另一槽位是否存在语义冲突
    const otherSlot = slot === "primary" ? "secondary" : "primary";
    const peerRow = db
      .prepare(
        `SELECT card_serial FROM project_cards
         WHERE project_id = ? AND kind = ? AND slot = ? AND enabled = 1`,
      )
      .get(args.projectId, card.kind, otherSlot) as { card_serial: string } | undefined;

    if (peerRow) {
      const peer = getCardBySerial(peerRow.card_serial);
      if (peer) {
        const conflict =
          card.conflictsWith.some((t) => peer.meta.tags.includes(t) || t === peer.id) ||
          peer.conflictsWith.some((t) => card.meta.tags.includes(t) || t === card.id);
        if (conflict) {
          warnings.push(
            `卡片「${card.meta.name}」与已挂载的「${peer.meta.name}」存在声明冲突，冲突维度将以主卡为准`,
          );
        }
      }
    }

    const ts = nowIso();
    db.prepare(
      `INSERT INTO project_cards (id, project_id, card_serial, kind, slot, weight, enabled, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, 1, ?)
       ON CONFLICT(project_id, kind, slot) DO UPDATE SET
         card_serial = excluded.card_serial,
         weight = excluded.weight,
         enabled = 1,
         updated_at = excluded.updated_at`,
    ).run(newId("pcard"), args.projectId, card.serialNumber, card.kind, slot, weight, ts);
  });

  return { warnings };
}

export function unbindProjectCard(
  projectId: string,
  kind: AnyCard["kind"],
  slot: "primary" | "secondary" = "primary",
): boolean {
  const res = getDb()
    .prepare("DELETE FROM project_cards WHERE project_id = ? AND kind = ? AND slot = ?")
    .run(projectId, kind, slot);
  return Number(res.changes) > 0;
}

export type ResolvedStyleProfile = {
  primary: StyleCard;
  secondary: StyleCard | null;
  /** 合并后的有效 DNA（冲突维度一律以主卡为准） */
  effectiveDna: StyleCard["dna"];
  /** 合并后的动作级技法（主卡全部 + 副卡前 3 条点缀） */
  effectiveDevices: string[];
  /** 合并去重后的禁用词 */
  effectiveBanned: string[];
  /** 合并后的样段池（主卡优先） */
  exemplars: StyleCard["exemplars"];
  warnings: string[];
};

/**
 * 解析项目当前激活的风格卡配置（分维度合并，不做黑盒插值）。
 */
export function getActiveProjectStyleProfile(projectId: string): ResolvedStyleProfile | null {
  const rows = getDb()
    .prepare(
      `SELECT * FROM project_cards
       WHERE project_id = ? AND kind = 'style' AND enabled = 1`,
    )
    .all(projectId) as ProjectCardRow[];

  if (rows.length === 0) return null;

  const primaryRow = rows.find((r) => r.slot === "primary");
  if (!primaryRow) return null;

  const primaryRaw = getCardBySerial(primaryRow.card_serial);
  if (!primaryRaw || primaryRaw.kind !== "style") return null;

  const secondaryRow = rows.find((r) => r.slot === "secondary");
  const secondaryRaw = secondaryRow ? getCardBySerial(secondaryRow.card_serial) : null;
  const secondary = secondaryRaw && secondaryRaw.kind === "style" ? secondaryRaw : null;

  const warnings: string[] = [];
  if (secondary) {
    const conflict =
      primaryRaw.conflictsWith.some((t) => secondary.meta.tags.includes(t) || t === secondary.id) ||
      secondary.conflictsWith.some((t) => primaryRaw.meta.tags.includes(t) || t === primaryRaw.id);
    if (conflict) {
      warnings.push(
        `主卡「${primaryRaw.meta.name}」与副卡「${secondary.meta.name}」存在冲突标签，冲突维度已按主卡锁定`,
      );
    }
  }

  // 分维度合并：DNA 骨架由主卡独掌；技法 = 主卡全量 + 副卡最多 3 条不重复点缀；禁用词取并集
  const effectiveDevices = [...primaryRaw.devices];
  if (secondary) {
    for (const d of secondary.devices.slice(0, 3)) {
      if (!effectiveDevices.includes(d)) effectiveDevices.push(`[副卡点缀] ${d}`);
    }
  }

  const effectiveBanned = Array.from(
    new Set([...primaryRaw.banned, ...(secondary?.banned ?? [])]),
  );

  // 样段池：主卡在前，副卡补充主卡缺失的场景类型
  const primaryScenes = new Set(primaryRaw.exemplars.map((e) => e.sceneType));
  const exemplars = [
    ...primaryRaw.exemplars,
    ...(secondary?.exemplars.filter((e) => !primaryScenes.has(e.sceneType)) ?? []),
  ];

  return {
    primary: primaryRaw,
    secondary,
    effectiveDna: primaryRaw.dna,
    effectiveDevices,
    effectiveBanned,
    exemplars,
    warnings,
  };
}

export function getActiveProjectStructureCards(projectId: string): StructureCard[] {
  const rows = getDb()
    .prepare(
      `SELECT * FROM project_cards
       WHERE project_id = ? AND kind = 'structure' AND enabled = 1
       ORDER BY CASE slot WHEN 'primary' THEN 0 ELSE 1 END`,
    )
    .all(projectId) as ProjectCardRow[];

  const out: StructureCard[] = [];
  for (const r of rows) {
    const card = getCardBySerial(r.card_serial);
    if (card && card.kind === "structure") out.push(card);
  }
  return out;
}
