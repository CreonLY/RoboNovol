/**
 * Eval runner —— 契约、判定与"写回"的回归测试。
 *
 * 设计取舍：
 *   1. 直接 import 真实代码（纯函数 + 写回逻辑），不走 HTTP。
 *   2. 默认不调模型：几秒跑完，可以每次改完 prompt 就按一下。
 *   3. 写回用例跑在**临时数据库**里，绝不碰 data/novel.db。
 *
 * 用法：npm run eval（脚本已带 TS 解析钩子）
 * 退出码非 0 表示有回归。
 */

import fs from "node:fs";
import os from "node:os";
import path from "node:path";

// 必须在第一次 getDb() 之前设置，db.ts 是懒加载的
const DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), "nh-eval-"));
process.env.NOVELHELPER_DATA_DIR = DATA_DIR;

import { buildChapterOutlineSchema, normalizeTitle } from "../src/lib/agent/schemas.ts";
import { canonicalizeVerdicts, decideAction } from "../src/lib/agent/critic-core.ts";
import { cases as pureCases, applyCases, manifest } from "../eval/cases.mjs";

const cases = [...pureCases, ...applyCases];

let passed = 0;
const failures = [];

function check(id, ok, detail) {
  if (ok) {
    passed += 1;
    console.log(`  ✓ ${id}`);
  } else {
    failures.push({ id, detail });
    console.log(`  ✗ ${id}  ${detail}`);
  }
}

const uid = (() => {
  let n = 0;
  return (p) => `${p}_${++n}`;
})();
const TS = new Date().toISOString();

function seedDb(db, projectId, seed) {
  db.exec("DELETE FROM characters; DELETE FROM threads; DELETE FROM memory_items;");

  for (const c of seed.characters ?? []) {
    db.prepare(
      `INSERT INTO characters (id, project_id, name, role, goal, knows, doesnt_know, constraints, state, last_seen_chapter, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, '[]', '[]', ?, ?, ?)`,
    ).run(
      uid("ch"),
      projectId,
      c.name,
      c.role ?? "配角",
      c.goal ?? "",
      JSON.stringify(c.knows ?? []),
      JSON.stringify(c.state ?? {}),
      c.lastSeen ?? null,
      TS,
    );
  }

  for (const t of seed.threads ?? []) {
    db.prepare(
      `INSERT INTO threads (id, project_id, type, title, detail, planted_chapter, planned_payoff_ch, actual_payoff_ch, status, updated_at)
       VALUES (?, ?, 'foreshadow', ?, '', ?, ?, ?, ?, ?)`,
    ).run(
      uid("th"),
      projectId,
      t.title,
      t.planted ?? 1,
      t.plannedPayoff ?? null,
      t.actualPayoff ?? null,
      t.status ?? "open",
      TS,
    );
  }

  for (const m of seed.memories ?? []) {
    db.prepare(
      `INSERT INTO memory_items (id, project_id, scope, subject, kind, text, first_chapter, last_chapter, hits, status, promoted_thread_id, updated_at)
       VALUES (?, ?, 'scene', ?, 'fact', ?, ?, ?, ?, 'active', NULL, ?)`,
    ).run(uid("mem"), projectId, m.subject, m.text, m.first, m.last, m.hits ?? 1, TS);
  }
}

function verifyApply(expect, db, result) {
  const problems = [];

  for (const s of expect.skippedIncludes ?? []) {
    if (!result.skipped.some((x) => x.includes(s))) {
      problems.push(`skipped 里没有「${s}」（实际 ${JSON.stringify(result.skipped)}）`);
    }
  }

  for (const [name, want] of Object.entries(expect.characters ?? {})) {
    const row = db
      .prepare("SELECT name, goal, knows, state, last_seen_chapter FROM characters WHERE name = ?")
      .get(name);
    if (!row) {
      problems.push(`角色 ${name} 不存在`);
      continue;
    }
    if ("lastSeen" in want && row.last_seen_chapter !== want.lastSeen) {
      problems.push(`${name}.last_seen 期望 ${want.lastSeen}，实际 ${row.last_seen_chapter}`);
    }
    if ("goal" in want && row.goal !== want.goal) {
      problems.push(`${name}.goal 期望「${want.goal}」，实际「${row.goal}」`);
    }
    const state = JSON.parse(row.state);
    for (const [k, v] of Object.entries(want.stateHas ?? {})) {
      if (String(state[k]) !== v) problems.push(`${name}.state.${k} 期望 ${v}，实际 ${state[k]}`);
    }
    const knows = JSON.parse(row.knows);
    for (const k of want.knowsIncludes ?? []) {
      if (!knows.includes(k)) problems.push(`${name}.knows 缺少「${k}」`);
    }
    if ("knowsLength" in want && knows.length !== want.knowsLength) {
      problems.push(`${name}.knows 长度期望 ${want.knowsLength}，实际 ${knows.length}`);
    }
  }

  for (const [title, want] of Object.entries(expect.threads ?? {})) {
    const row = db
      .prepare("SELECT status, actual_payoff_ch FROM threads WHERE title = ?")
      .get(title);
    if (!row) {
      problems.push(`线索 ${title} 不存在`);
      continue;
    }
    if ("status" in want && row.status !== want.status) {
      problems.push(`${title}.status 期望 ${want.status}，实际 ${row.status}`);
    }
    if ("actualPayoff" in want && row.actual_payoff_ch !== want.actualPayoff) {
      problems.push(`${title}.actual_payoff 期望 ${want.actualPayoff}，实际 ${row.actual_payoff_ch}`);
    }
  }

  if ("threadCount" in expect) {
    const n = db.prepare("SELECT COUNT(*) n FROM threads").get().n;
    if (n !== expect.threadCount) problems.push(`线索总数期望 ${expect.threadCount}，实际 ${n}`);
  }

  if ("sceneFacts" in expect && result.sceneFacts !== expect.sceneFacts) {
    problems.push(`sceneFacts 期望 ${expect.sceneFacts}，实际 ${result.sceneFacts}`);
  }

  if ("expired" in expect && result.expired !== expect.expired) {
    problems.push(`expired 期望 ${expect.expired}，实际 ${result.expired}`);
  }

  if (expect.memories) {
    const rows = db.prepare("SELECT subject, hits, status FROM memory_items ORDER BY id").all();
    expect.memories.forEach((want, i) => {
      const row = rows[i];
      if (!row) {
        problems.push(`第 ${i} 条情境不存在`);
        return;
      }
      for (const [k, v] of Object.entries(want)) {
        if (row[k] !== v) problems.push(`第 ${i} 条情境 ${k} 期望 ${v}，实际 ${row[k]}`);
      }
    });
  }

  return problems;
}

for (const c of cases) {
  try {
    if (c.kind === "outline") {
      const schema = buildChapterOutlineSchema({
        intent: { mode: "auto", constraintIds: [] },
        manifest,
        characterNames: c.context?.characterNames ?? ["沈砚", "老周"],
        threadTitles: c.context?.threadTitles ?? ["半枚铜钥匙", "封河"],
      });
      const r = schema.safeParse(c.input);
      if (r.success) {
        check(c.id, c.expect.ok === true, `期望拒绝，实际通过`);
      } else {
        const paths = r.error.issues.map((i) => i.path.join("."));
        const hit = c.expect.path ? paths.some((p) => p.startsWith(c.expect.path)) : true;
        check(
          c.id,
          c.expect.ok === false && hit,
          `期望在 ${c.expect.path ?? "*"} 处拒绝，实际 issues=${JSON.stringify(paths)}`,
        );
      }
      continue;
    }

    if (c.kind === "decision") {
      const byId = new Map(manifest.constraints.map((x) => [x.id, x]));
      const constraints = c.input.constraints.map((id) => byId.get(id)).filter(Boolean);
      const verdicts = c.input.verdicts.map((v) => ({ ...v, evidence: "", why: "", span: "", source: "llm" }));
      const d = decideAction(verdicts, constraints);
      check(c.id, d.action === c.expect.action, `期望 ${c.expect.action}，实际 ${d.action}`);
      continue;
    }

    if (c.kind === "dedupe") {
      const out = canonicalizeVerdicts(
        c.input.map((v) => ({ ...v, evidence: "", why: "", span: "", source: "llm" })),
      ).map((v) => ({ constraintId: v.constraintId, status: v.status }));
      const ok =
        out.length === c.expect.length &&
        c.expect.every((e) => out.some((o) => o.constraintId === e.constraintId && o.status === e.status));
      check(c.id, ok, `实际 ${JSON.stringify(out)}`);
      continue;
    }

    if (c.kind === "normalize") {
      const out = normalizeTitle(c.input);
      check(c.id, out === c.expect, `期望 ${JSON.stringify(c.expect)}，实际 ${JSON.stringify(out)}`);
      continue;
    }

    if (c.kind === "apply") {
      const { getDb, getOrCreateDefaultProject } = await import("../src/lib/db.ts");
      const { applyChapterExtract } = await import("../src/lib/agent/state-apply.ts");

      const db = getDb();
      const project = getOrCreateDefaultProject();
      seedDb(db, project.id, c.seed ?? {});

      const result = applyChapterExtract({
        projectId: project.id,
        idx: c.chapterIdx,
        extract: c.extract,
        text: c.text,
        memoryTtl: c.ttl ?? 3,
      });

      const problems = verifyApply(c.expect, db, result);
      check(c.id, problems.length === 0, problems.join("；"));
      continue;
    }

    check(c.id, false, `未知用例类型 ${c.kind}`);
  } catch (err) {
    check(c.id, false, `异常：${err instanceof Error ? err.message : String(err)}`);
  }
}

// 清理临时库：先关连接再删，否则 Windows 上文件锁会挡住
try {
  const { closeDb } = await import("../src/lib/db.ts");
  closeDb();
} catch {
  // 没有 apply 用例时可能没加载过 db
}
try {
  fs.rmSync(DATA_DIR, { recursive: true, force: true });
} catch {
  // 删不掉就留在系统临时目录，不影响结果
}

const total = cases.length;
console.log(`\n${total - failures.length}/${total} 通过`);

if (failures.length > 0) {
  console.log("\n失败明细：");
  for (const f of failures) console.log(`  - ${f.id}: ${f.detail}`);
  process.exit(1);
}
console.log("没有回归。");
