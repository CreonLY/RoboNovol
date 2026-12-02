"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import type { ModelConfigPatch, RoleName, RoleOverride } from "@/lib/config";
import type { AgentEvent } from "@/lib/agent/events";

type PublicCfg = {
  baseUrl: string;
  model: string;
  temperature: number;
  maxTokens: number;
  jsonMode: boolean;
  roles: Partial<Record<RoleName, RoleOverride>>;
  hasApiKey: boolean;
  apiKeyHint: string;
};

type Preset = {
  id: string;
  label: string;
  baseUrl: string;
  model: string;
  jsonMode: boolean;
  note: string;
};

type ProjectView = {
  id: string;
  title: string;
  genre: string;
  premise: string;
  styleSample: string;
};

type SectionReport = {
  name: string;
  chars: number;
  tokens: number;
  optional: boolean;
};

type StepView = {
  name: string;
  status: "running" | "done" | "failed";
  error?: string;
};

type LogLine = { t: string; text: string };

type WorldState = {
  currentChapter: number;
  characters: {
    id: string;
    name: string;
    role: string;
    goal: string;
    state: Record<string, unknown>;
    knows: string[];
    lastSeenChapter: number | null;
    freshness: "active" | "cooling" | "absent";
  }[];
  threads: {
    id: string;
    title: string;
    status: string;
    plantedChapter: number | null;
    plannedPayoffChapter: number | null;
    actualPayoffChapter: number | null;
    overdue: boolean;
    detail: string;
  }[];
  memories: {
    id: string;
    subject: string;
    text: string;
    firstChapter: number;
    lastChapter: number;
    age: number;
    hits: number;
    candidate: boolean;
  }[];
  recentEdits: { action: string; target_type: string; created_at: string }[];
  staleChapters: {
    id: string;
    idx: number;
    title: string;
    stale_reason: string;
    contract_version: number;
  }[];
};

const DEFAULT_CFG: PublicCfg = {
  baseUrl: "https://api.deepseek.com/v1",
  model: "deepseek-chat",
  temperature: 1,
  maxTokens: 4096,
  jsonMode: true,
  roles: {},
  hasApiKey: false,
  apiKeyHint: "",
};

/**
 * 视图对象 → 写命令。
 *
 * 只挑可写字段，绝不 `{ ...cfg }`：
 * PublicCfg 里的 hasApiKey / apiKeyHint 是服务端派生出来的只读字段，回传回去
 * 就是"把 response 当 request"，服务端 strict 契约会直接拒掉。
 *
 * 这里用 ModelConfigPatch 标注返回类型，而不是手写一个匿名对象——
 * 一旦将来服务端加了字段、前端漏了同步，tsc 会在这里报错，而不是等用户点保存时 422。
 */
function toModelConfigPatch(cfg: PublicCfg, apiKey: string): ModelConfigPatch {
  const patch: ModelConfigPatch = {
    baseUrl: cfg.baseUrl,
    model: cfg.model,
    temperature: cfg.temperature,
    maxTokens: cfg.maxTokens,
    jsonMode: cfg.jsonMode,
    roles: cfg.roles,
  };
  const key = apiKey.trim();
  // 空串不发：语义是"不修改密钥"，省略字段比发空串更不容易被误解析
  if (key) patch.apiKey = key;
  return patch;
}

export default function Home() {
  const [cfg, setCfg] = useState<PublicCfg>(DEFAULT_CFG);
  const [presets, setPresets] = useState<Preset[]>([]);
  const [apiKey, setApiKey] = useState("");

  const [project, setProject] = useState<ProjectView>({
    id: "",
    title: "未命名作品",
    genre: "",
    premise: "",
    styleSample: "",
  });

  const [brief, setBrief] = useState("");
  const [chapterIdx, setChapterIdx] = useState(1);
  const [policy, setPolicy] = useState<"auto" | "none" | "must">("auto");
  const [intentIds, setIntentIds] = useState("");
  const [resumeId, setResumeId] = useState("");
  const [skipApproval, setSkipApproval] = useState(false);
  const [approval, setApproval] = useState<{
    chapterId: string;
    chapterIdx: number;
    outline: Record<string, unknown>;
    title: string;
    coreEvent: string;
    hook: string;
    targetWords: number;
    beatsText: string;
  } | null>(null);
  const [world, setWorld] = useState<WorldState | null>(null);

  const loadWorld = useCallback(async () => {
    try {
      const res = await fetch("/api/state");
      if (!res.ok) return;
      setWorld((await res.json()) as WorldState);
    } catch {
      // 面板加载失败不影响主流程
    }
  }, []);

  /** 所有写操作的唯一入口。命令式 API：先办事，再重载投影。 */
  const act = useCallback(
    async (payload: Record<string, unknown>) => {
      try {
        const res = await fetch("/api/state/actions", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify(payload),
        });
        if (!res.ok) {
          const data = (await res.json().catch(() => ({}))) as { error?: string };
          setNotice(`操作失败：${data.error ?? res.status}`);
          return false;
        }
        await loadWorld();
        return true;
      } catch (e) {
        setNotice(`操作失败：${e instanceof Error ? e.message : String(e)}`);
        return false;
      }
    },
    [loadWorld],
  );

  // ── 角色编辑态 ──
  const [editing, setEditing] = useState<string | null>(null);
  const [editGoal, setEditGoal] = useState("");
  const [editKnows, setEditKnows] = useState("");
  const [editState, setEditState] = useState<{ k: string; v: string }[]>([]);

  const startEdit = (c: WorldState["characters"][number]) => {
    setEditing(c.id);
    setEditGoal(c.goal);
    setEditKnows(c.knows.join("\n"));
    setEditState(Object.entries(c.state).map(([k, v]) => ({ k, v: String(v) })));
  };

  const saveEdit = async (id: string) => {
    const state: Record<string, string> = {};
    for (const row of editState) {
      const k = row.k.trim();
      if (k) state[k] = row.v;
    }
    const ok = await act({
      action: "update-character",
      id,
      goal: editGoal,
      knows: editKnows
        .split("\n")
        .map((s) => s.trim())
        .filter(Boolean),
      state,
    });
    if (ok) {
      setEditing(null);
      log("已保存角色状态");
    }
  };

  const [running, setRunning] = useState(false);
  const [steps, setSteps] = useState<StepView[]>([]);
  const [sections, setSections] = useState<SectionReport[]>([]);
  const [contextInfo, setContextInfo] = useState<{ total: number; budget: number } | null>(null);
  const [outline, setOutline] = useState<unknown>(null);
  const [draft, setDraft] = useState("");
  const [logs, setLogs] = useState<LogLine[]>([]);
  const [usage, setUsage] = useState<{ prompt: number; completion: number } | null>(null);
  const [verdicts, setVerdicts] = useState<
    { constraintId: string; status: "pass" | "fail" | "unclear"; why: string; evidence: string }[]
  >([]);
  const [decision, setDecision] = useState("");
  const [stateInfo, setStateInfo] = useState<
    {
      chars: number;
      threads: number;
      planted: number;
      sceneFacts: number;
      expired: number;
      skipped: string[];
    } | null
  >(null);
  const [tab, setTab] = useState<"draft" | "outline" | "verify" | "context" | "log">("draft");
  const [notice, setNotice] = useState("");

  const draftRef = useRef<HTMLDivElement>(null);
  const abortRef = useRef<AbortController | null>(null);

  const log = useCallback((text: string) => {
    setLogs((prev) => [
      ...prev.slice(-199),
      { t: new Date().toLocaleTimeString("zh-CN", { hour12: false }), text },
    ]);
  }, []);

  useEffect(() => {
    void (async () => {
      try {
        const [s, p] = await Promise.all([
          fetch("/api/settings").then((r) => r.json()),
          fetch("/api/project").then((r) => r.json()),
        ]);
        setCfg({ ...DEFAULT_CFG, ...s.config });
        setPresets(s.presets ?? []);
        setProject(p.project);
      } catch (e) {
        log(`初始化失败：${e instanceof Error ? e.message : String(e)}`);
      }
    })();
  }, [log]);

  useEffect(() => {
    void loadWorld();
  }, [loadWorld]);

  useEffect(() => {
    const el = draftRef.current;
    if (el) el.scrollTop = el.scrollHeight;
  }, [draft]);

  const saveCfg = async () => {
    setNotice("");
    const res = await fetch("/api/settings", {
      method: "PUT",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(toModelConfigPatch(cfg, apiKey)),
    });
    const data = await res.json();
    if (!res.ok) {
      setNotice(data.error + "：" + (data.issues ?? []).join("；"));
      return;
    }
    setCfg({ ...DEFAULT_CFG, ...data.config });
    setApiKey("");
    setNotice("模型配置已保存");
  };

  const saveProject = async () => {
    setNotice("");
    const res = await fetch("/api/project", {
      method: "PUT",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        title: project.title,
        genre: project.genre,
        premise: project.premise,
        styleSample: project.styleSample,
      }),
    });
    const data = await res.json();
    if (!res.ok) {
      setNotice(data.error + "：" + (data.issues ?? []).join("；"));
      return;
    }
    setProject(data.project);
    setNotice("作品设定已保存");
  };

  const applyPreset = (p: Preset) => {
    setCfg((prev) => ({ ...prev, baseUrl: p.baseUrl, model: p.model, jsonMode: p.jsonMode }));
  };

  const resetRunState = () => {
    setSteps([]);
    setSections([]);
    setOutline(null);
    setDraft("");
    setUsage(null);
    setVerdicts([]);
    setDecision("");
    setStateInfo(null);
    setLogs([]);
    setTab("draft");
    setNotice("");
  };

  /** 两个端点（生成 / 续跑）共用同一个 SSE 消费逻辑。 */
  const consume = async (res: Response) => {
    if (!res.ok || !res.body) {
      const data = (await res.json().catch(() => ({}))) as { error?: string };
      throw new Error(data.error ?? `HTTP ${res.status}`);
    }

    const reader = res.body.getReader();
    const decoder = new TextDecoder("utf-8");
    let buffer = "";

    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      buffer += decoder.decode(value, { stream: true });

      let boundary = buffer.indexOf("\n\n");
      while (boundary >= 0) {
        const frame = buffer.slice(0, boundary);
        buffer = buffer.slice(boundary + 2);
        boundary = buffer.indexOf("\n\n");

        const line = frame.split("\n").find((l) => l.startsWith("data:"));
        if (!line) continue;
        const payload = line.slice(5).trim();
        if (!payload || payload === "{}") continue;

        handleEvent(JSON.parse(payload) as AgentEvent);
      }
    }
  };

  const run = async () => {
    if (running) return;
    setRunning(true);
    resetRunState();
    const ac = new AbortController();
    abortRef.current = ac;

    try {
      const res = await fetch("/api/generate", {
        method: "POST",
        headers: { "content-type": "application/json" },
        signal: ac.signal,
        body: JSON.stringify({
          chapterIdx,
          brief,
          skipApproval,
          intent: {
            mode: policy,
            constraintIds:
              policy === "must"
                ? intentIds
                    .split(/[,，\s]+/)
                    .map((s) => s.trim())
                    .filter(Boolean)
                : [],
          },
        }),
      });

      await consume(res);
    } catch (e) {
      const message = e instanceof Error ? e.message : String(e);
      if (ac.signal.aborted) {
        log("已停止（正文保留在最后一次落盘的位置，可用 runId 续跑）");
        setNotice("已停止");
      } else {
        log(`失败：${message}`);
        setNotice(`生成失败：${message}`);
      }
    } finally {
      abortRef.current = null;
      setRunning(false);
    }
  };

  /** 续跑：沿用原 runId，从最后一个成功的 step 之后继续。 */
  const resume = async () => {
    const id = resumeId.trim();
    if (running || !id) return;
    setRunning(true);
    resetRunState();
    const ac = new AbortController();
    abortRef.current = ac;

    try {
      const res = await fetch("/api/resume", {
        method: "POST",
        headers: { "content-type": "application/json" },
        signal: ac.signal,
        body: JSON.stringify({ runId: id }),
      });
      await consume(res);
    } catch (e) {
      const message = e instanceof Error ? e.message : String(e);
      if (ac.signal.aborted) {
        log("续跑已停止");
        setNotice("续跑已停止");
      } else {
        log(`续跑失败：${message}`);
        setNotice(`续跑失败：${message}`);
      }
    } finally {
      abortRef.current = null;
      setRunning(false);
    }
  };

  const stop = () => {
    abortRef.current?.abort();
  };

  /** 批准章纲并继续生成（阶段 3 的第二段）。 */
  const approve = async () => {
    if (!approval || running) return;
    setRunning(true);
    const ac = new AbortController();
    abortRef.current = ac;
    try {
      const outline = {
        ...approval.outline,
        title: approval.title,
        coreEvent: approval.coreEvent,
        hook: approval.hook,
        targetWords: approval.targetWords,
        beats: approval.beatsText
          .split("\n")
          .map((s) => s.trim())
          .filter(Boolean),
      };
      log("已批准章纲，继续生成");
      setApproval(null);
      const res = await fetch("/api/approve", {
        method: "POST",
        headers: { "content-type": "application/json" },
        signal: ac.signal,
        body: JSON.stringify({ chapterId: approval.chapterId, outline }),
      });
      await consume(res);
    } catch (e) {
      const message = e instanceof Error ? e.message : String(e);
      if (ac.signal.aborted) {
        log("已停止");
      } else {
        log(`批准失败：${message}`);
        setNotice(`批准失败：${message}`);
      }
    } finally {
      abortRef.current = null;
      setRunning(false);
    }
  };

  const handleEvent = (ev: AgentEvent) => {
    switch (ev.type) {
      case "run":
        log(`run ${ev.runId} · 第 ${ev.chapterIdx} 章`);
        break;
      case "resumed":
        log(`续跑 ${ev.runId} · 从 ${ev.fromStep} 开始`);
        setNotice(`续跑：从 ${ev.fromStep} 继续`);
        break;
      case "step":
        setSteps((prev) => {
          const rest = prev.filter((s) => s.name !== ev.name);
          return [...rest, { name: ev.name, status: ev.status, error: ev.error }];
        });
        log(`step ${ev.name} → ${ev.status}`);
        break;
      case "context":
        setSections(ev.sections);
        setContextInfo({ total: ev.totalTokens, budget: ev.budget });
        log(`上下文装配（${ev.step}）：${ev.totalTokens} tok / 预算 ${ev.budget}`);
        break;
      case "outline":
        setOutline(ev.data);
        log("章纲已通过契约校验");
        break;
      case "approval-required": {
        const data = ev.data as unknown as {
          title: string;
          coreEvent: string;
          hook: string;
          targetWords: number;
          beats: string[];
        };
        setOutline(ev.data);
        setApproval({
          chapterId: ev.chapterId,
          chapterIdx: ev.chapterIdx,
          outline: ev.data as unknown as Record<string, unknown>,
          title: data.title,
          coreEvent: data.coreEvent,
          hook: data.hook,
          targetWords: data.targetWords,
          beatsText: data.beats.join("\n"),
        });
        setTab("outline");
        log("章纲待批准：改完点「批准并继续」");
        break;
      }
      case "delta":
        setDraft((prev) => prev + ev.text);
        break;
      case "checkpoint":
        log(`已落盘 ${ev.chars} 字`);
        break;
      case "verdicts":
        setVerdicts(ev.verdicts);
        log(
          `${ev.phase === "recheck" ? "复验" : "校验"}完成：${ev.verdicts.length} 条判定`,
        );
        break;
      case "decision":
        setDecision(ev.action);
        log(
          `决策 ${ev.action}` + (ev.reasons.length ? `：${ev.reasons.join("；")}` : ""),
        );
        break;
      case "revision":
        setDraft(ev.text);
        log("已按校验结果定向重写");
        break;
      case "expanded":
        setDraft(ev.text);
        log(`低于下限，已扩写至 ${ev.words} 字${ev.met ? "" : "（仍未达标）"}`);
        break;
      case "state":
        setStateInfo({
          chars: ev.updatedCharacters,
          threads: ev.updatedThreads,
          planted: ev.plantedThreads,
          sceneFacts: ev.sceneFacts,
          expired: ev.expired,
          skipped: ev.skipped,
        });
        log(
          `状态写回：人物 ${ev.updatedCharacters}、线索 ${ev.updatedThreads}、新伏笔 ${ev.plantedThreads}、情境 ${ev.sceneFacts}` +
            (ev.expired ? `、过期 ${ev.expired}` : "") +
            (ev.skipped.length ? `（跳过 ${ev.skipped.length}）` : ""),
        );
        break;
      case "usage":
        setUsage((prev) => ({
          prompt: (prev?.prompt ?? 0) + ev.usage.promptTokens,
          completion: (prev?.completion ?? 0) + ev.usage.completionTokens,
        }));
        break;
      case "done":
        log(`完成：${ev.words} 字`);
        setNotice(`第 ${ev.chapterIdx} 章已生成，共 ${ev.words} 字`);
        void loadWorld();
        break;
      case "error":
        log(`错误：${ev.message}`);
        setNotice(`生成失败：${ev.message}`);
        break;
      default: {
        // 穷尽性检查：新增事件类型而这里没处理时，这一行会编译报错
        const unreachable: never = ev;
        log(`未知事件 ${JSON.stringify(unreachable).slice(0, 120)}`);
      }
    }
  };

  return (
    <main className="app">
      <header className="topbar">
        <h1>NovelHelper</h1>
        <span className="sub">分层上下文 · 故事状态机 · 契约校验</span>
        <span className="spacer" />
        <a className="btn" href="/bible">
          故事设定
        </a>
        <span className={"badge " + (cfg.hasApiKey ? "ok" : "warn")}>
          {cfg.hasApiKey ? `模型已配置 ${cfg.apiKeyHint}` : "模型未配置"}
        </span>
      </header>

      <div className="grid">
        {/* ── 左列：配置 ─────────────────────────────────────────── */}
        <div className="col">
          <section className="card">
            <h2>
              模型网关
              <span className="badge">{cfg.model}</span>
            </h2>

            {presets.length > 0 && (
              <div className="row" style={{ marginBottom: 12 }}>
                {presets.map((p) => (
                  <button
                    key={p.id}
                    className="btn"
                    title={p.note}
                    onClick={() => applyPreset(p)}
                    type="button"
                  >
                    {p.label}
                  </button>
                ))}
              </div>
            )}

            <div className="field">
              <label>Base URL（OpenAI 兼容端点）</label>
              <input
                className="mono"
                value={cfg.baseUrl}
                onChange={(e) => setCfg({ ...cfg, baseUrl: e.target.value })}
              />
            </div>

            <div className="field">
              <label>模型名</label>
              <input
                className="mono"
                value={cfg.model}
                onChange={(e) => setCfg({ ...cfg, model: e.target.value })}
              />
            </div>

            <div className="field">
              <label>API Key{cfg.hasApiKey ? "（留空表示不修改）" : ""}</label>
              <input
                className="mono"
                type="password"
                placeholder={cfg.hasApiKey ? "已保存，留空即沿用" : "sk-..."}
                value={apiKey}
                onChange={(e) => setApiKey(e.target.value)}
              />
            </div>

            <div className="row">
              <div className="field grow">
                <label>温度</label>
                <input
                  type="number"
                  step="0.1"
                  min="0"
                  max="2"
                  value={cfg.temperature}
                  onChange={(e) => setCfg({ ...cfg, temperature: Number(e.target.value) })}
                />
              </div>
              <div className="field grow">
                <label>max_tokens</label>
                <input
                  type="number"
                  min="256"
                  max="65536"
                  value={cfg.maxTokens}
                  onChange={(e) => setCfg({ ...cfg, maxTokens: Number(e.target.value) })}
                />
              </div>
            </div>

            <div className="row" style={{ marginBottom: 12 }}>
              <label className="hint" style={{ display: "flex", gap: 6, alignItems: "center" }}>
                <input
                  type="checkbox"
                  style={{ width: "auto" }}
                  checked={cfg.jsonMode}
                  onChange={(e) => setCfg({ ...cfg, jsonMode: e.target.checked })}
                />
                端点支持 response_format: json_object
              </label>
            </div>

            <div className="field">
              <label>分角色模型（留空 = 用默认）</label>
              {(["outline", "draft", "critic", "extract"] as const).map((role) => (
                <div className="row" key={role} style={{ marginBottom: 6 }}>
                  <span className="muted" style={{ width: 64, fontSize: 12 }}>
                    {role}
                  </span>
                  <input
                    className="mono grow"
                    placeholder={cfg.model}
                    value={cfg.roles?.[role]?.model ?? ""}
                    onChange={(e) => {
                      const next = { ...cfg.roles };
                      const v = e.target.value.trim();
                      if (v) next[role] = { ...(next[role] ?? {}), model: v };
                      else delete next[role];
                      setCfg({ ...cfg, roles: next });
                    }}
                  />
                </div>
              ))}
              <p className="hint">
                outline / critic 用强模型、draft 用性价比模型，通常能省一半以上。
              </p>
            </div>

            <button className="btn primary" onClick={() => void saveCfg()} type="button">
              保存模型配置
            </button>
            <p className="hint" style={{ marginTop: 10 }}>
              密钥只存在本地 SQLite（<code>data/novel.db</code>），不会回传到浏览器。
            </p>
          </section>

          <section className="card">
            <h2>作品设定</h2>

            <div className="field">
              <label>标题</label>
              <input
                value={project.title}
                onChange={(e) => setProject({ ...project, title: e.target.value })}
              />
            </div>

            <div className="field">
              <label>题材</label>
              <input
                placeholder="如：东方玄幻 / 都市异能 / 悬疑"
                value={project.genre}
                onChange={(e) => setProject({ ...project, genre: e.target.value })}
              />
            </div>

            <div className="field">
              <label>核心设定（一两段说清世界规则与主线）</label>
              <textarea
                value={project.premise}
                onChange={(e) => setProject({ ...project, premise: e.target.value })}
                placeholder="世界规则、力量体系、主角处境、主线冲突……"
              />
            </div>

            <div className="field">
              <label>风格样本（贴 300~1500 字你自己的旧文或目标文风）</label>
              <textarea
                className="mono"
                value={project.styleSample}
                onChange={(e) => setProject({ ...project, styleSample: e.target.value })}
                placeholder="这段文字会作为 few-shot 影响句长、对话密度与语气，不会抄内容。"
              />
            </div>

            <button className="btn" onClick={() => void saveProject()} type="button">
              保存设定
            </button>
          </section>
        </div>

        {/* ── 右列：运行 ─────────────────────────────────────────── */}
        <div className="col">
          <section className="card">
            <h2>
              生成控制
              {notice && <span className="badge warn">{notice}</span>}
            </h2>

            <div className="row" style={{ marginBottom: 12 }}>
              <div className="field" style={{ width: 100, marginBottom: 0 }}>
                <label>章序</label>
                <input
                  type="number"
                  min="1"
                  value={chapterIdx}
                  onChange={(e) => setChapterIdx(Number(e.target.value))}
                />
              </div>
              <div className="field grow" style={{ marginBottom: 0 }}>
                <label>本章要求（可空）</label>
                <input
                  value={brief}
                  onChange={(e) => setBrief(e.target.value)}
                  placeholder="如：让主角第一次动用金手指，但代价要显现"
                />
              </div>
              <div className="field" style={{ width: 168, marginBottom: 0 }}>
                <label>本章约束意图</label>
                <select
                  value={policy}
                  onChange={(e) => setPolicy(e.target.value as "auto" | "none" | "must")}
                >
                  <option value="auto">auto · 模型判断</option>
                  <option value="must">must · 必须触发</option>
                  <option value="none">none · 不得违反</option>
                </select>
              </div>
              {policy === "must" && (
                <div className="field" style={{ width: 180, marginBottom: 0 }}>
                  <label>约束 id（逗号分隔）</label>
                  <input
                    className="mono"
                    placeholder="vow-1"
                    value={intentIds}
                    onChange={(e) => setIntentIds(e.target.value)}
                  />
                </div>
              )}
              <label className="hint" style={{ display: "flex", gap: 6, alignItems: "center" }}>
                <input
                  type="checkbox"
                  style={{ width: "auto" }}
                  checked={skipApproval}
                  onChange={(e) => setSkipApproval(e.target.checked)}
                />
                跳过章纲批准
              </label>
              <button
                className="btn primary"
                style={{ alignSelf: "flex-end" }}
                onClick={() => void run()}
                disabled={running || !cfg.hasApiKey}
                type="button"
              >
                {running ? "生成中…" : "生成本章"}
              </button>
              {running && (
                <button
                  className="btn"
                  style={{ alignSelf: "flex-end" }}
                  onClick={stop}
                  type="button"
                >
                  停止
                </button>
              )}
            </div>

            <div className="row" style={{ marginBottom: 12 }}>
              <div className="field grow" style={{ marginBottom: 0 }}>
                <label>续跑（粘贴 runId，从最后一个成功的 step 继续）</label>
                <input
                  className="mono"
                  placeholder="run_4d75881adfe7432a"
                  value={resumeId}
                  onChange={(e) => setResumeId(e.target.value)}
                />
              </div>
              <button
                className="btn"
                style={{ alignSelf: "flex-end" }}
                onClick={() => void resume()}
                disabled={running || !resumeId.trim()}
                type="button"
              >
                续跑
              </button>
            </div>

            <div className="steps">
              {steps.length === 0 && <span className="muted">尚未运行</span>}
              {steps.map((s) => (
                <div key={s.name} className={`step ${s.status}`}>
                  <span className="dot" />
                  <span>{s.name}</span>
                  <span className="muted">{s.status}</span>
                  {s.error && <span style={{ color: "var(--err)" }}>{s.error}</span>}
                </div>
              ))}
            </div>

            {usage && (
              <p className="hint" style={{ marginTop: 10 }}>
                token：输入 {usage.prompt} / 输出 {usage.completion}
              </p>
            )}
          </section>

          {approval && (
            <section className="card" style={{ borderColor: "var(--accent)" }}>
              <h2>
                章纲待批准 · 第 {approval.chapterIdx} 章
                <span className="badge warn">改完再点批准</span>
              </h2>

              <div className="field">
                <label>章节标题</label>
                <input
                  value={approval.title}
                  onChange={(e) => setApproval({ ...approval, title: e.target.value })}
                />
              </div>

              <div className="field">
                <label>核心事件</label>
                <input
                  value={approval.coreEvent}
                  onChange={(e) => setApproval({ ...approval, coreEvent: e.target.value })}
                />
              </div>

              <div className="field">
                <label>beats（每行一拍，顺序即写作顺序）</label>
                <textarea
                  className="mono"
                  style={{ minHeight: 130 }}
                  value={approval.beatsText}
                  onChange={(e) => setApproval({ ...approval, beatsText: e.target.value })}
                />
              </div>

              <div className="row">
                <div className="field grow">
                  <label>章末钩子</label>
                  <input
                    value={approval.hook}
                    onChange={(e) => setApproval({ ...approval, hook: e.target.value })}
                  />
                </div>
                <div className="field" style={{ width: 120 }}>
                  <label>目标字数</label>
                  <input
                    type="number"
                    value={approval.targetWords}
                    onChange={(e) =>
                      setApproval({ ...approval, targetWords: Number(e.target.value) })
                    }
                  />
                </div>
              </div>

              {Array.isArray(approval.outline.newCharacters) &&
                (approval.outline.newCharacters as { name: string; role: string }[]).length > 0 && (
                  <p className="hint">
                    本章新引入角色：
                    {(approval.outline.newCharacters as { name: string; role: string }[])
                      .map((c) => `${c.name}（${c.role}）`)
                      .join("、")}
                    —— 批准后自动建档
                  </p>
                )}

              <div className="row">
                <button
                  className="btn primary"
                  type="button"
                  onClick={() => void approve()}
                  disabled={running}
                >
                  批准并继续生成
                </button>
                <button className="btn" type="button" onClick={() => setApproval(null)}>
                  先放着
                </button>
              </div>
              <p className="hint" style={{ marginTop: 8 }}>
                批准后按这份章纲写正文。obligations（约束义务）本次不可改，仍在下方章纲 JSON 里可查。
              </p>
            </section>
          )}

          <section className="card">
            <h2>
              输出
              {decision && (
                <span
                  className={
                    "badge " +
                    (decision === "accept" ? "ok" : decision === "rewrite" ? "warn" : "err")
                  }
                >
                  {decision}
                </span>
              )}
              {contextInfo && (
                <span className="badge">
                  {contextInfo.total} / {contextInfo.budget} tok
                </span>
              )}
            </h2>

            <div className="tabs">
              {(
                [
                  ["draft", "正文"],
                  ["outline", "章纲"],
                  ["verify", `校验${verdicts.length ? ` ${verdicts.filter((v) => v.status !== "pass").length}/${verdicts.length}` : ""}`],
                  ["context", "上下文"],
                  ["log", "日志"],
                ] as const
              ).map(([key, label]) => (
                <button
                  key={key}
                  className={`tab ${tab === key ? "active" : ""}`}
                  onClick={() => setTab(key)}
                  type="button"
                >
                  {label}
                </button>
              ))}
            </div>

            {tab === "draft" && (
              <div className="draft" ref={draftRef}>
                {draft}
              </div>
            )}

            {tab === "outline" && (
              <pre className="pre">{outline ? JSON.stringify(outline, null, 2) : "（待生成）"}</pre>
            )}

            {tab === "verify" && (
              <div className="ctx">
                {verdicts.length === 0 && <span className="muted">（待生成）</span>}
                {verdicts.map((v) => (
                  <div key={v.constraintId} className="ctx-row" title={v.evidence}>
                    <span>
                      <span
                        style={{
                          color:
                            v.status === "pass"
                              ? "var(--ok)"
                              : v.status === "fail"
                                ? "var(--err)"
                                : "var(--warn)",
                        }}
                      >
                        ●
                      </span>{" "}
                      {v.constraintId}
                    </span>
                    <span className="muted">{v.status}</span>
                    <span className="muted" style={{ fontSize: 11 }}>
                      {v.why}
                    </span>
                  </div>
                ))}
                <p className="hint" style={{ marginTop: 8 }}>
                  ● 绿=通过　黄=拿不准（需人工看一眼）　红=不通过
                </p>

                {stateInfo && (
                  <div style={{ marginTop: 12, borderTop: "1px solid var(--border)", paddingTop: 10 }}>
                    <div className="hint">
                      状态写回：人物 {stateInfo.chars} · 线索 {stateInfo.threads} · 新伏笔{" "}
                      {stateInfo.planted} · 情境 {stateInfo.sceneFacts}
                      {stateInfo.expired > 0 ? ` · 过期 ${stateInfo.expired}` : ""}
                    </div>
                    {stateInfo.skipped.length > 0 && (
                      <div className="hint" style={{ color: "var(--warn)" }}>
                        跳过 {stateInfo.skipped.length} 条：{stateInfo.skipped.join("；")}
                      </div>
                    )}
                  </div>
                )}
              </div>
            )}

            {tab === "context" && (
              <div className="ctx">
                {sections.length === 0 && <span className="muted">（待生成）</span>}
                {sections.map((s) => {
                  const max = Math.max(...sections.map((x) => x.tokens), 1);
                  return (
                    <div key={s.name} className="ctx-row" title={`${s.chars} 字符`}>
                      <span>
                        {s.optional ? "◇ " : "◆ "}
                        {s.name}
                      </span>
                      <span className="muted">{s.tokens} tok</span>
                      <span className="bar">
                        <i
                          className={s.optional ? "opt" : ""}
                          style={{ width: `${Math.round((s.tokens / max) * 100)}%` }}
                        />
                      </span>
                    </div>
                  );
                })}
                <p className="hint" style={{ marginTop: 8 }}>
                  ◆ 必保段（状态事实）　◇ 可裁剪段（预算不足时先砍）
                </p>
              </div>
            )}

            {tab === "log" && (
              <pre className="pre">
                {logs.map((l) => `${l.t}  ${l.text}`).join("\n") || "（暂无）"}
              </pre>
            )}
          </section>
        </div>
      </div>

      {/* ── 世界状态（只读投影） ─────────────────────────────────── */}
      <section className="card" style={{ marginTop: 16 }}>
        <h2>
          世界状态
          {world && <span className="badge">已写到第 {world.currentChapter} 章</span>}
        </h2>

        {!world && <span className="muted">加载中…</span>}

        {world && (
          <div className="world-grid">
            {/* 角色 */}
            <div>
              <div className="world-title">角色（{world.characters.length}）</div>
              {world.characters.map((c) => (
                <div key={c.id} className="world-item">
                  <div className="world-head">
                    <strong>{c.name}</strong>
                    <span className="muted" style={{ fontSize: 11 }}>
                      {c.role}
                    </span>
                    <span
                      className={
                        "badge " + (c.freshness === "active" ? "ok" : c.freshness === "cooling" ? "warn" : "")
                      }
                    >
                      {c.freshness === "active"
                        ? "在场"
                        : c.freshness === "cooling"
                          ? "退场"
                          : "未出场"}
                    </span>
                    <span className="spacer" />
                    <button
                      className="btn mini"
                      onClick={() => (editing === c.id ? setEditing(null) : startEdit(c))}
                      type="button"
                    >
                      {editing === c.id ? "取消" : "编辑"}
                    </button>
                  </div>
                  <div className="hint" style={{ marginBottom: 4 }}>
                    {c.lastSeenChapter ? `最近第 ${c.lastSeenChapter} 章` : "尚未登场"} · 已知{" "}
                    {c.knows.length} 条
                  </div>

                  {editing === c.id ? (
                    <div className="edit-box">
                      <label className="hint">目标</label>
                      <input value={editGoal} onChange={(e) => setEditGoal(e.target.value)} />

                      <label className="hint" style={{ marginTop: 8 }}>
                        状态（键值对）
                      </label>
                      {editState.map((row, i) => (
                        <div key={i} className="row" style={{ marginBottom: 6 }}>
                          <input
                            className="mono"
                            style={{ width: 96 }}
                            value={row.k}
                            placeholder="键"
                            onChange={(e) => {
                              const next = [...editState];
                              next[i] = { ...next[i], k: e.target.value };
                              setEditState(next);
                            }}
                          />
                          <input
                            className="grow"
                            value={row.v}
                            placeholder="值"
                            onChange={(e) => {
                              const next = [...editState];
                              next[i] = { ...next[i], v: e.target.value };
                              setEditState(next);
                            }}
                          />
                          <button
                            className="btn mini"
                            type="button"
                            onClick={() => setEditState(editState.filter((_, j) => j !== i))}
                          >
                            删
                          </button>
                        </div>
                      ))}
                      <button
                        className="btn mini"
                        type="button"
                        onClick={() => setEditState([...editState, { k: "", v: "" }])}
                      >
                        + 添加状态
                      </button>

                      <label className="hint" style={{ marginTop: 10, display: "block" }}>
                        已知（每行一条）
                      </label>
                      <textarea
                        className="mono"
                        style={{ minHeight: 80 }}
                        value={editKnows}
                        onChange={(e) => setEditKnows(e.target.value)}
                      />

                      <button
                        className="btn primary mini"
                        style={{ marginTop: 8 }}
                        type="button"
                        onClick={() => void saveEdit(c.id)}
                      >
                        保存
                      </button>
                    </div>
                  ) : (
                    <>
                      {c.goal && (
                        <div className="world-kv">
                          <span className="muted">目标</span>
                          <span>{c.goal}</span>
                        </div>
                      )}
                      {Object.entries(c.state).map(([k, v]) => (
                        <div key={k} className="world-kv">
                          <span className="muted">{k}</span>
                          <span>{String(v)}</span>
                        </div>
                      ))}
                    </>
                  )}
                </div>
              ))}
            </div>

            {/* 线索 */}
            <div>
              <div className="world-title">线索（{world.threads.length}）</div>
              {world.threads.map((t) => (
                <div key={t.id} className="world-item">
                  <div className="world-head">
                    <strong>{t.title}</strong>
                    {t.overdue && <span className="badge err">逾期</span>}
                    <span className="spacer" />
                    <button
                      className="btn mini"
                      type="button"
                      title="硬删除。只是不想看的话，应该改成 paid 或 dormant"
                      onClick={() => {
                        if (window.confirm(`删除线索「${t.title}」？此操作不可撤销。`)) {
                          void act({ action: "delete-thread", id: t.id });
                        }
                      }}
                    >
                      删除
                    </button>
                  </div>
                  <div className="hint">
                    {t.status}
                    {t.plantedChapter ? ` · 埋于第 ${t.plantedChapter} 章` : ""}
                    {t.actualPayoffChapter
                      ? ` · 第 ${t.actualPayoffChapter} 章回收`
                      : t.plannedPayoffChapter
                        ? ` · 计划第 ${t.plannedPayoffChapter} 章回收`
                        : ""}
                  </div>
                </div>
              ))}
            </div>

            {/* 情境 */}
            <div>
              <div className="world-title">情境记忆（{world.memories.length}）</div>
              {world.memories.length === 0 && (
                <div className="hint">（暂无：环境事实会在章末抽取时写入，3 章后过期）</div>
              )}
              {world.memories.map((m) => (
                <div key={m.id} className="world-item">
                  <div className="world-head">
                    <span>{m.subject}</span>
                    <span className="muted" style={{ fontSize: 11 }}>
                      {m.age === 0 ? "本章" : `${m.age} 章前`}
                      {m.hits > 1 ? ` · 提到 ${m.hits} 次` : ""}
                    </span>
                    {m.candidate && <span className="badge warn">候选线索</span>}
                  </div>
                  <div className="world-kv">
                    <span>{m.text}</span>
                  </div>
                  <div className="row" style={{ marginTop: 6 }}>
                    <button
                      className={"btn mini " + (m.candidate ? "primary" : "")}
                      type="button"
                      onClick={() => void act({ action: "promote-memory", id: m.id })}
                    >
                      升格为线索
                    </button>
                    <button
                      className="btn mini"
                      type="button"
                      onClick={() => void act({ action: "discard-memory", id: m.id })}
                    >
                      丢弃
                    </button>
                  </div>
                </div>
              ))}
            </div>
          </div>
        )}

        {world && world.staleChapters.length > 0 && (
          <div style={{ marginTop: 12, borderTop: "1px solid var(--border)", paddingTop: 10 }}>
            <span className="hint" style={{ color: "var(--warn)" }}>
              受影响的章节（改设定后需你判断是否重写）：
            </span>
            {world.staleChapters.map((c) => (
              <div key={c.id} className="world-kv" style={{ gridTemplateColumns: "1fr auto" }}>
                <span>
                  第 {c.idx} 章《{c.title}》 · {c.stale_reason}
                </span>
                <button
                  className="btn mini"
                  type="button"
                  onClick={() => void act({ action: "clear-stale", chapterId: c.id })}
                >
                  我知道了
                </button>
              </div>
            ))}
          </div>
        )}

        {world && world.recentEdits.length > 0 && (
          <div style={{ marginTop: 12, borderTop: "1px solid var(--border)", paddingTop: 8 }}>
            <span className="hint">最近人工修改：</span>
            <span className="hint" style={{ color: "var(--text)" }}>
              {world.recentEdits
                .map((e) => `${e.action}(${e.target_type}) ${e.created_at.slice(5, 16).replace("T", " ")}`)
                .join(" · ")}
            </span>
          </div>
        )}
      </section>
    </main>
  );
}
