/**
 * Eval runner —— 契约与判定的回归测试。
 *
 * 设计取舍：
 *   1. 直接 import 纯函数，不走 HTTP：测的是逻辑，不是网络与 SSE。
 *   2. 默认不调模型：几秒跑完，可以每次改完 prompt 就按一下。
 *   3. 用例是数据（eval/cases.mjs），加一条不需要改 runner。
 *
 * 用法：npm run eval
 * 退出码非 0 表示有回归。
 */

import { buildChapterOutlineSchema, normalizeTitle } from "../src/lib/agent/schemas.ts";
import { canonicalizeVerdicts, decideAction } from "../src/lib/agent/critic-core.ts";
import { cases, manifest } from "../eval/cases.mjs";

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

    check(c.id, false, `未知用例类型 ${c.kind}`);
  } catch (err) {
    check(c.id, false, `异常：${err instanceof Error ? err.message : String(err)}`);
  }
}

const total = cases.length;
console.log(`\n${total - failures.length}/${total} 通过`);

if (failures.length > 0) {
  console.log("\n失败明细：");
  for (const f of failures) console.log(`  - ${f.id}: ${f.detail}`);
  process.exit(1);
}
console.log("没有回归。");
