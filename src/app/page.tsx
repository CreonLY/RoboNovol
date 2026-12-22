"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import type { RoleName, RoleOverride } from "@/lib/config";
import type { AgentEvent } from "@/lib/agent/events";
import type { ChapterSnapshot, WorkspaceTree } from "@/lib/workspace";
import { useI18n } from "@/lib/i18n";
import { ThemeToggle } from "./ThemeToggle";
import { AutoTextarea } from "./AutoTextarea";
import { BrandLogo } from "./BrandLogo";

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

export default function Home() {
  const { t } = useI18n();
  const [cfg, setCfg] = useState<PublicCfg>(DEFAULT_CFG);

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
  const [autoPolish, setAutoPolish] = useState(true);
  const [polishing, setPolishing] = useState(false);
  const [topTab, setTopTab] = useState<"workbench" | "world">("workbench");
  const [wsTree, setWsTree] = useState<WorkspaceTree | null>(null);
  const [creatingProj, setCreatingProj] = useState(false);
  const [newProjTitle, setNewProjTitle] = useState("");
  const [newProjGenre, setNewProjGenre] = useState("");
  const [newProjManifest, setNewProjManifest] = useState("projects/starmerc/constraints.json");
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
  const [cardList, setCardList] = useState<
    Array<{ serialNumber: string; kind: "style" | "structure"; id: string; version: string; name: string }>
  >([]);
  const [cardBindings, setCardBindings] = useState<
    Array<{ cardSerial: string; kind: "style" | "structure"; slot: "primary" | "secondary" }>
  >([]);

  const loadCards = useCallback(async () => {
    try {
      const res = await fetch("/api/cards");
      if (!res.ok) return;
      const data = (await res.json()) as {
        cards?: Array<{
          serialNumber: string;
          kind: "style" | "structure";
          id: string;
          version: string;
          name: string;
        }>;
        bindings?: Array<{
          cardSerial: string;
          kind: "style" | "structure";
          slot: "primary" | "secondary";
        }>;
      };
      setCardList(data.cards ?? []);
      setCardBindings(data.bindings ?? []);
    } catch {
      // 卡片状态加载失败不影响主流程
    }
  }, []);

  const setCardSlot = async (
    kind: "style" | "structure",
    slot: "primary" | "secondary",
    cardSerial: string,
  ) => {
    const body = cardSerial
      ? { action: "bind", cardSerial, slot }
      : { action: "unbind", kind, slot };
    const res = await fetch("/api/cards", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(body),
    });
    const data = (await res.json()) as {
      error?: string;
      warnings?: string[];
      snapshot?: { cards?: typeof cardList; bindings?: typeof cardBindings };
    };
    if (!res.ok) {
      setNotice(`挂卡失败：${data.error ?? res.status}`);
      return;
    }
    if (data.snapshot) {
      setCardList(data.snapshot.cards ?? []);
      setCardBindings(data.snapshot.bindings ?? []);
    } else {
      await loadCards();
    }
    setNotice(
      cardSerial
        ? `已挂载${kind === "style" ? "风格" : "结构"}卡` +
            (data.warnings?.length ? `（${data.warnings.join("；")}）` : "")
        : `已卸下${kind === "style" ? "风格" : "结构"}卡`,
    );
  };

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
    {
      constraintId: string;
      status: "pass" | "fail" | "unclear";
      why: string;
      evidence: string;
      panel?: "code" | "rules" | "info-boundary" | "beats";
    }[]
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

  const applySnapshot = useCallback((tree: WorkspaceTree, snap: ChapterSnapshot) => {
    setWsTree(tree);
    setChapterIdx(snap.chapterIdx);
    setBrief(snap.brief);
    setDraft(snap.draft);
    setOutline(snap.outline);
    setSteps(snap.steps);
    setVerdicts(snap.verdicts);
    setDecision(snap.decision);
    setUsage(snap.usage);
    setResumeId(tree.defaultResumeRunId);
    if (snap.pendingApproval) {
      const ol = snap.pendingApproval.outline;
      setApproval({
        chapterId: snap.pendingApproval.chapterId,
        chapterIdx: snap.pendingApproval.chapterIdx,
        outline: ol as unknown as Record<string, unknown>,
        title: ol.title,
        coreEvent: ol.coreEvent,
        hook: ol.hook,
        targetWords: ol.targetWords,
        beatsText: (ol.beats ?? []).join("\n"),
      });
      setTab("outline");
    } else {
      setApproval(null);
    }
  }, []);

  const loadWorkspace = useCallback(
    async (opts: { restoreEditor?: boolean } = {}) => {
      try {
        const res = await fetch("/api/workspace");
        if (!res.ok) return;
        const data = (await res.json()) as { tree: WorkspaceTree; snapshot: ChapterSnapshot };
        if (opts.restoreEditor) {
          applySnapshot(data.tree, data.snapshot);
        } else {
          setWsTree(data.tree);
          if (data.tree.defaultResumeRunId) {
            setResumeId((prev) => prev || data.tree.defaultResumeRunId);
          }
        }
      } catch {
        // 工作台树加载失败不影响主流程
      }
    },
    [applySnapshot],
  );

  const reloadProjectBundle = useCallback(async () => {
    const pRes = await fetch("/api/project");
    if (pRes.ok) {
      const p = (await pRes.json()) as { project: ProjectView };
      setProject(p.project);
    }
    await Promise.all([loadWorld(), loadCards()]);
  }, [loadWorld, loadCards]);

  const wsAction = async (body: Record<string, unknown>, msg?: string) => {
    if (running) {
      setNotice("当前有生成任务正在运行，请先停止后再切换项目或章节");
      return;
    }
    try {
      const res = await fetch("/api/workspace", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(body),
      });
      const data = (await res.json()) as {
        error?: string;
        tree?: WorkspaceTree;
        snapshot?: ChapterSnapshot;
      };
      if (!res.ok || !data.tree || !data.snapshot) {
        setNotice(`切换失败：${data.error ?? res.status}`);
        return;
      }
      applySnapshot(data.tree, data.snapshot);
      if (body.action === "switch-project" || body.action === "create-project") {
        await reloadProjectBundle();
      }
      if (msg) setNotice(msg);
    } catch (e) {
      setNotice(`切换失败：${e instanceof Error ? e.message : String(e)}`);
    }
  };

  useEffect(() => {
    void (async () => {
      try {
        const [s, p] = await Promise.all([
          fetch("/api/settings").then((r) => r.json()),
          fetch("/api/project").then((r) => r.json()),
        ]);
        setCfg({ ...DEFAULT_CFG, ...s.config });
        setProject(p.project);
        await loadWorkspace({ restoreEditor: true });
      } catch (e) {
        log(`初始化失败：${e instanceof Error ? e.message : String(e)}`);
      }
    })();
  }, [log, loadWorkspace]);

  useEffect(() => {
    void loadWorld();
    void loadCards();
  }, [loadWorld, loadCards]);

  useEffect(() => {
    const el = draftRef.current;
    if (el) el.scrollTop = el.scrollHeight;
  }, [draft]);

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
    setNotice(t("project.saved"));
    void loadWorkspace({ restoreEditor: false });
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
          autoPolish,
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
        void loadWorkspace({ restoreEditor: false });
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
      case "polished":
        setDraft(ev.text);
        log(
          `去 AI 味润色（${ev.model}）：Slop ${ev.beforeScore} → ${ev.afterScore}，` +
            `修改 ${ev.replaced} 段` +
            (ev.rolledBack > 0 ? `，守卫回滚 ${ev.rolledBack} 段` : ""),
        );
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
        void loadWorkspace({ restoreEditor: false });
        break;
      case "error":
        log(`错误：${ev.message}`);
        setNotice(`生成失败：${ev.message}`);
        void loadWorkspace({ restoreEditor: false });
        break;
      default: {
        // 穷尽性检查：新增事件类型而这里没处理时，这一行会编译报错
        const unreachable: never = ev;
        log(`未知事件 ${JSON.stringify(unreachable).slice(0, 120)}`);
      }
    }
  };

  const manualPolish = async () => {
    if (!draft.trim() || polishing || running) return;
    setPolishing(true);
    setNotice("正在按活跃去 AI 味规则包做段落级局部润色…");
    try {
      const res = await fetch("/api/slop", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ action: "polish-text", text: draft, chapterIdx }),
      });
      const data = (await res.json()) as {
        error?: string;
        text?: string;
        replaced?: number;
        rolledBack?: Array<{ paragraphIndex: number; reason: string }>;
        beforeScore?: number;
        afterScore?: number;
        model?: string;
      };
      if (!res.ok) throw new Error(data.error ?? String(res.status));
      if (data.text) setDraft(data.text);
      const rbCount = data.rolledBack?.length ?? 0;
      const msg =
        (data.replaced ?? 0) > 0
          ? `局部去味完成（${data.model}）：Slop ${data.beforeScore} → ${data.afterScore}，改写 ${data.replaced} 段${rbCount ? `（守卫回滚 ${rbCount} 段）` : ""}`
          : `当前正文 Slop=${data.beforeScore ?? 0}，无需改动${rbCount ? `（${rbCount} 段未过守卫已保留原文）` : ""}`;
      setNotice(msg);
      log(msg);
    } catch (e) {
      const msg = `去味润色失败：${e instanceof Error ? e.message : String(e)}`;
      setNotice(msg);
      log(msg);
    } finally {
      setPolishing(false);
    }
  };

  return (
    <main className="app">
      <div className="sticky-header">
        <header className="topbar">
          <h1>
            <BrandLogo />
          </h1>
          <span className="sub">{t("app.subtitle")}</span>
          <div className="row" style={{ gap: 6, marginLeft: 8 }}>
            <button
              className={"btn " + (topTab === "workbench" ? "primary" : "")}
              type="button"
              onClick={() => setTopTab("workbench")}
            >
              {t("nav.workbench")}
            </button>
            <button
              className={"btn " + (topTab === "world" ? "primary" : "")}
              type="button"
              onClick={() => {
                setTopTab("world");
                void loadWorld();
              }}
            >
              {t("nav.world")}
              {world && ` (${t("tree.chaptersCount", { n: world.currentChapter })})`}
              {world && world.staleChapters.length > 0 && ` · ${world.staleChapters.length} ${t("tree.staleBadge")}`}
            </button>
          </div>
          <span className="spacer" />
          <a className="btn" href="/bible">
            {t("nav.bible")}
          </a>
          <a className="btn" href="/cards">
            {t("nav.cards")}
          </a>
          <a className="btn" href="/settings">
            {t("nav.settings")}
          </a>
          <ThemeToggle />
          <a
            href="/settings"
            className={"badge " + (cfg.hasApiKey ? "ok" : "warn")}
            style={{ textDecoration: "none" }}
            title={t("nav.settings")}
          >
            {cfg.hasApiKey
              ? t("model.configured", { hint: cfg.apiKeyHint })
              : t("model.unconfigured")}
          </a>
        </header>

        <nav className="breadcrumb-bar" aria-label="Breadcrumb">
          <span>{project.title || t("app.name")}</span>
          <span>/</span>
          <span className={topTab === "world" ? "crumb-active" : ""}>
            {topTab === "world" ? t("nav.world") : t("nav.workbench")}
          </span>
          {topTab === "workbench" && (() => {
            const activeProj = wsTree?.projects.find((p) => p.id === wsTree.activeProjectId);
            const activeCh = activeProj?.chapters.find((c) => c.id === wsTree?.activeChapterId);
            return (
              <>
                <span>/</span>
                <span className="crumb-active">
                  {activeCh
                    ? t("tree.chapterRow", { idx: activeCh.idx, title: activeCh.title })
                    : t("tree.newChapter", { idx: chapterIdx })}
                </span>
              </>
            );
          })()}
          <span className="spacer" />
          {notice && <span className="badge warn">{notice}</span>}
        </nav>
      </div>

      {topTab === "workbench" && (
      <div className="grid">
        {/* ── 左列（随屏浮动固定）：项目管理树 + 作品设定 + 卡片挂载 ── */}
        <div className="col sticky-sidebar">
          <section className="card">
            <h2>
              {t("tree.title")}
              <button
                className="btn mini"
                type="button"
                onClick={() => setCreatingProj((v) => !v)}
              >
                {creatingProj ? t("tree.cancel") : t("tree.newProject")}
              </button>
            </h2>

            {creatingProj && (
              <div className="edit-box" style={{ marginBottom: 10 }}>
                <label className="hint">{t("tree.newProjTitle")}</label>
                <input
                  value={newProjTitle}
                  onChange={(e) => setNewProjTitle(e.target.value)}
                  placeholder={t("tree.newProjTitlePlaceholder")}
                />
                <label className="hint" style={{ marginTop: 6 }}>
                  {t("tree.newProjGenre")}
                </label>
                <input
                  value={newProjGenre}
                  onChange={(e) => setNewProjGenre(e.target.value)}
                  placeholder={t("tree.newProjGenrePlaceholder")}
                />
                <label className="hint" style={{ marginTop: 6 }}>
                  {t("tree.newProjManifest")}
                </label>
                <select
                  value={newProjManifest}
                  onChange={(e) => setNewProjManifest(e.target.value)}
                >
                  {(wsTree?.availableManifests ?? []).map((m) => (
                    <option key={m.relPath} value={m.relPath}>
                      {m.label} ({m.relPath})
                    </option>
                  ))}
                </select>
                <button
                  className="btn primary mini"
                  style={{ marginTop: 8 }}
                  type="button"
                  onClick={() => {
                    if (!newProjTitle.trim()) return;
                    void wsAction(
                      {
                        action: "create-project",
                        title: newProjTitle.trim(),
                        genre: newProjGenre.trim(),
                        manifestPath: newProjManifest,
                      },
                      `${newProjTitle.trim()}`,
                    );
                    setNewProjTitle("");
                    setNewProjGenre("");
                    setCreatingProj(false);
                  }}
                >
                  {t("tree.createAndEnter")}
                </button>
              </div>
            )}

            <div className="tree">
              {!wsTree && <span className="muted">{t("tree.loading")}</span>}
              {(wsTree?.projects ?? []).map((p) => {
                const isActiveProj = p.id === wsTree?.activeProjectId;
                return (
                  <div
                    key={p.id}
                    className={"tree-project " + (isActiveProj ? "active" : "")}
                  >
                    <div
                      className="tree-head"
                      onClick={() => {
                        if (!isActiveProj) {
                          void wsAction(
                            { action: "switch-project", projectId: p.id },
                            p.title,
                          );
                        }
                      }}
                    >
                      <span>{isActiveProj ? "📂" : "📁"}</span>
                      <strong>{p.title}</strong>
                      <span className="spacer" />
                      <span className="badge">{t("tree.chaptersCount", { n: p.chapterCount })}</span>
                    </div>

                    {isActiveProj && (
                      <div className="tree-folder">
                        <div className="tree-folder-title">
                          {t("tree.chaptersFolder")}
                        </div>
                        {p.chapters.length === 0 && (
                          <span className="hint" style={{ paddingLeft: 8 }}>
                            {t("tree.noChapters")}
                          </span>
                        )}
                        {p.chapters.map((ch) => {
                          const isCurrent = wsTree?.activeChapterId === ch.id;
                          return (
                            <button
                              key={ch.id}
                              type="button"
                              className={"tree-item " + (isCurrent ? "active" : "")}
                              onClick={() =>
                                void wsAction(
                                  { action: "select-chapter", chapterId: ch.id },
                                  t("tree.chapterRow", { idx: ch.idx, title: ch.title }),
                                )
                              }
                            >
                              <span style={{ overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>
                                {t("tree.chapterRow", { idx: ch.idx, title: ch.title })}
                              </span>
                              <span className="row" style={{ gap: 4, flexWrap: "nowrap" }}>
                                {ch.stale && <span className="badge warn">{t("tree.staleBadge")}</span>}
                                <span className="muted" style={{ fontSize: 11 }}>
                                  {ch.wordCount > 0 ? t("tree.wordsSuffix", { n: ch.wordCount }) : ch.status}
                                </span>
                              </span>
                            </button>
                          );
                        })}
                        <button
                          type="button"
                          className={
                            "tree-item " + (wsTree?.activeChapterId === null ? "active" : "")
                          }
                          onClick={() =>
                            void wsAction(
                              { action: "new-chapter" },
                              p.maxChapterIdx > 0
                                ? t("tree.newChapterAfter", { idx: p.maxChapterIdx + 1, prev: p.maxChapterIdx })
                                : t("tree.newChapter", { idx: p.maxChapterIdx + 1 }),
                            )
                          }
                        >
                          <span>
                            {p.maxChapterIdx > 0
                              ? t("tree.newChapterAfter", { idx: p.maxChapterIdx + 1, prev: p.maxChapterIdx })
                              : t("tree.newChapter", { idx: p.maxChapterIdx + 1 })}
                          </span>
                        </button>

                        <div className="tree-folder-title">{t("tree.assetsFolder")}</div>
                        <a className="tree-item" href="/bible" style={{ textDecoration: "none" }}>
                          <span>{t("tree.storyBible")}</span>
                          <span className="muted" style={{ fontSize: 11 }}>
                            {p.bibleStatus}/{p.volumeStatus}
                          </span>
                        </a>
                        <a className="tree-item" href="/cards" style={{ textDecoration: "none" }}>
                          <span>{t("tree.cardsAssets")}</span>
                          <span className="muted" style={{ fontSize: 11 }}>
                            {t("tree.cardsBound", { n: p.boundCardCount })}
                          </span>
                        </a>
                        <div className="tree-item" style={{ cursor: "default" }} title={p.manifestPath}>
                          <span>{t("tree.constraintsFile")}</span>
                          <span className="muted mono" style={{ fontSize: 10 }}>
                            {p.manifestPath.split("/").slice(-2).join("/")}
                          </span>
                        </div>
                      </div>
                    )}
                  </div>
                );
              })}
            </div>
          </section>

          <section className="card">
            <h2>{t("project.title")}</h2>

            <div className="field">
              <label>{t("project.fieldTitle")}</label>
              <input
                value={project.title}
                onChange={(e) => setProject({ ...project, title: e.target.value })}
              />
            </div>

            <div className="field">
              <label>{t("project.fieldGenre")}</label>
              <input
                placeholder={t("project.fieldGenrePlaceholder")}
                value={project.genre}
                onChange={(e) => setProject({ ...project, genre: e.target.value })}
              />
            </div>

            <div className="field">
              <label>{t("project.fieldPremise")}</label>
              <AutoTextarea
                minHeight={84}
                maxHeight={240}
                value={project.premise}
                onChange={(e) => setProject({ ...project, premise: e.target.value })}
                placeholder={t("project.fieldPremisePlaceholder")}
              />
            </div>

            <div className="field">
              <label>{t("project.fieldStyleSample")}</label>
              <AutoTextarea
                className="mono"
                minHeight={84}
                maxHeight={220}
                value={project.styleSample}
                onChange={(e) => setProject({ ...project, styleSample: e.target.value })}
                placeholder={t("project.fieldStyleSamplePlaceholder")}
              />
            </div>

            <button className="btn" onClick={() => void saveProject()} type="button">
              {t("project.save")}
            </button>
          </section>

          <section className="card">
            <h2>
              {t("cardsPanel.title")}
              <a className="badge" href="/cards" style={{ textDecoration: "none" }}>
                {t("cardsPanel.openWorkshop")}
              </a>
            </h2>

            {cardList.length === 0 ? (
              <p className="sub" style={{ margin: 0 }}>
                {t("cardsPanel.empty")}
              </p>
            ) : (
              <>
                <div className="field">
                  <label>{t("cardsPanel.primaryStyle")}</label>
                  <select
                    value={
                      cardBindings.find((b) => b.kind === "style" && b.slot === "primary")
                        ?.cardSerial ?? ""
                    }
                    onChange={(e) => void setCardSlot("style", "primary", e.target.value)}
                  >
                    <option value="">{t("cardsPanel.noneStyle")}</option>
                    {cardList
                      .filter((c) => c.kind === "style")
                      .map((c) => (
                        <option key={c.serialNumber} value={c.serialNumber}>
                          {c.name} ({c.id}@{c.version})
                        </option>
                      ))}
                  </select>
                </div>

                <div className="field">
                  <label>{t("cardsPanel.secondaryStyle")}</label>
                  <select
                    value={
                      cardBindings.find((b) => b.kind === "style" && b.slot === "secondary")
                        ?.cardSerial ?? ""
                    }
                    onChange={(e) => void setCardSlot("style", "secondary", e.target.value)}
                  >
                    <option value="">{t("cardsPanel.noneSecondary")}</option>
                    {cardList
                      .filter((c) => c.kind === "style")
                      .map((c) => (
                        <option key={c.serialNumber} value={c.serialNumber}>
                          {c.name} ({c.id}@{c.version})
                        </option>
                      ))}
                  </select>
                </div>

                <div className="field" style={{ marginBottom: 0 }}>
                  <label>{t("cardsPanel.structureCard")}</label>
                  <select
                    value={
                      cardBindings.find((b) => b.kind === "structure" && b.slot === "primary")
                        ?.cardSerial ?? ""
                    }
                    onChange={(e) => void setCardSlot("structure", "primary", e.target.value)}
                  >
                    <option value="">{t("cardsPanel.noneStruct")}</option>
                    {cardList
                      .filter((c) => c.kind === "structure")
                      .map((c) => (
                        <option key={c.serialNumber} value={c.serialNumber}>
                          {c.name} ({c.id}@{c.version})
                        </option>
                      ))}
                  </select>
                </div>
              </>
            )}
          </section>
        </div>

        {/* ── 右列：运行与全高输出 ─────────────────────────────────── */}
        <div className="col">
          <section className="card">
            <h2>
              {t("gen.title")}
              {notice && <span className="badge warn">{notice}</span>}
            </h2>

            <div className="row" style={{ marginBottom: 12 }}>
              <div className="field" style={{ width: 100, marginBottom: 0 }}>
                <label>{t("gen.chapterIdx")}</label>
                <input
                  type="number"
                  min="1"
                  value={chapterIdx}
                  onChange={(e) => setChapterIdx(Number(e.target.value))}
                />
              </div>
              <div className="field grow" style={{ marginBottom: 0 }}>
                <label>{t("gen.brief")}</label>
                <input
                  value={brief}
                  onChange={(e) => setBrief(e.target.value)}
                  placeholder={t("gen.briefPlaceholder")}
                />
              </div>
              <div className="field" style={{ width: 168, marginBottom: 0 }}>
                <label>{t("gen.intent")}</label>
                <select
                  value={policy}
                  onChange={(e) => setPolicy(e.target.value as "auto" | "none" | "must")}
                >
                  <option value="auto">{t("gen.intentAuto")}</option>
                  <option value="must">{t("gen.intentMust")}</option>
                  <option value="none">{t("gen.intentNone")}</option>
                </select>
              </div>
              {policy === "must" && (
                <div className="field" style={{ width: 180, marginBottom: 0 }}>
                  <label>{t("gen.intentIds")}</label>
                  <input
                    className="mono"
                    placeholder="equip-tier-cap / overclock-limit"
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
                {t("gen.skipApproval")}
              </label>
              <label
                className="hint"
                style={{ display: "flex", gap: 6, alignItems: "center" }}
                title={t("gen.autoPolishTip")}
              >
                <input
                  type="checkbox"
                  style={{ width: "auto" }}
                  checked={autoPolish}
                  onChange={(e) => setAutoPolish(e.target.checked)}
                />
                {t("gen.autoPolish")}
              </label>
              <button
                className="btn primary"
                style={{ alignSelf: "flex-end" }}
                onClick={() => void run()}
                disabled={running || !cfg.hasApiKey}
                type="button"
              >
                {running ? t("gen.running") : t("gen.start")}
              </button>
              {running && (
                <button
                  className="btn"
                  style={{ alignSelf: "flex-end" }}
                  onClick={stop}
                  type="button"
                >
                  {t("gen.stop")}
                </button>
              )}
            </div>

            <div className="row" style={{ marginBottom: 12 }}>
              <div className="field grow" style={{ marginBottom: 0 }}>
                <label>{t("gen.resumeLabel")}</label>
                <select
                  value={resumeId}
                  onChange={(e) => setResumeId(e.target.value)}
                >
                  {(() => {
                    const activeProj = wsTree?.projects.find(
                      (p) => p.id === wsTree.activeProjectId,
                    );
                    const runs = activeProj?.runs ?? [];
                    if (runs.length === 0) {
                      return <option value="">{t("gen.resumeEmpty")}</option>;
                    }
                    return runs.map((r) => (
                      <option key={r.id} value={r.id}>
                        {r.label}
                      </option>
                    ));
                  })()}
                </select>
              </div>
              <button
                className="btn"
                style={{ alignSelf: "flex-end" }}
                onClick={() => void resume()}
                disabled={running || !resumeId.trim()}
                type="button"
              >
                {t("gen.resumeBtn")}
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
                {t("approval.title", { idx: approval.chapterIdx })}
              </h2>

              <div className="field">
                <label>{t("approval.fieldTitle")}</label>
                <input
                  value={approval.title}
                  onChange={(e) => setApproval({ ...approval, title: e.target.value })}
                />
              </div>

              <div className="field">
                <label>{t("approval.fieldCoreEvent")}</label>
                <input
                  value={approval.coreEvent}
                  onChange={(e) => setApproval({ ...approval, coreEvent: e.target.value })}
                />
              </div>

              <div className="field">
                <label>{t("approval.fieldBeats")}</label>
                <AutoTextarea
                  className="mono"
                  minHeight={130}
                  maxHeight={300}
                  value={approval.beatsText}
                  onChange={(e) => setApproval({ ...approval, beatsText: e.target.value })}
                />
              </div>

              <div className="row">
                <div className="field grow">
                  <label>{t("approval.fieldHook")}</label>
                  <input
                    value={approval.hook}
                    onChange={(e) => setApproval({ ...approval, hook: e.target.value })}
                  />
                </div>
                <div className="field" style={{ width: 120 }}>
                  <label>{t("approval.fieldTargetWords")}</label>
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
                    {(approval.outline.newCharacters as { name: string; role: string }[])
                      .map((c) => `${c.name} (${c.role})`)
                      .join(" · ")}
                  </p>
                )}

              <div className="row">
                <button
                  className="btn primary"
                  type="button"
                  onClick={() => void approve()}
                  disabled={running}
                >
                  {t("approval.approveBtn")}
                </button>
                <button className="btn" type="button" onClick={() => setApproval(null)}>
                  {t("approval.laterBtn")}
                </button>
              </div>
              <p className="hint" style={{ marginTop: 8 }}>
                {t("approval.hint")}
              </p>
            </section>
          )}

          <section className="card output-card">
            <h2>
              {t("output.title")}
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
                  ["draft", t("output.tabDraft")],
                  ["outline", t("output.tabOutline")],
                  ["verify", `${t("output.tabVerify")}${verdicts.length ? ` ${verdicts.filter((v) => v.status !== "pass").length}/${verdicts.length}` : ""}`],
                  ["context", t("output.tabContext")],
                  ["log", t("output.tabLog")],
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
              <>
                {draft.trim().length > 0 && (
                  <div className="row" style={{ justifyContent: "space-between", marginBottom: 8 }}>
                    <span className="hint">
                      {t("output.draftMeta", { n: draft.replace(/\s/g, "").length })}
                    </span>
                    <button
                      className="btn mini"
                      type="button"
                      disabled={running || polishing || !cfg.hasApiKey}
                      onClick={() => void manualPolish()}
                    >
                      {polishing ? t("output.polishing") : t("output.polishNow")}
                    </button>
                  </div>
                )}
                <div className="draft" ref={draftRef}>
                  {draft}
                </div>
              </>
            )}

            {tab === "outline" && (
              <pre className="pre">{outline ? JSON.stringify(outline, null, 2) : t("output.waiting")}</pre>
            )}

            {tab === "verify" && (
              <div className="ctx">
                {verdicts.length === 0 && <span className="muted">{t("output.waiting")}</span>}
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
                      {v.panel && (
                        <span className="badge" style={{ marginRight: 6, fontSize: 10 }}>
                          {v.panel === "rules"
                            ? t("panel.rules")
                            : v.panel === "info-boundary"
                              ? t("panel.infoBoundary")
                              : v.panel === "beats"
                                ? t("panel.beats")
                                : t("panel.code")}
                        </span>
                      )}
                      {v.constraintId}
                    </span>
                    <span className="muted">{v.status}</span>
                    <span className="muted" style={{ fontSize: 11 }}>
                      {v.why}
                    </span>
                  </div>
                ))}
                <p className="hint" style={{ marginTop: 8 }}>
                  {t("output.verdictLegend")}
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
                {sections.length === 0 && <span className="muted">{t("output.waiting")}</span>}
                {sections.map((s) => {
                  const max = Math.max(...sections.map((x) => x.tokens), 1);
                  return (
                    <div key={s.name} className="ctx-row" title={`${s.chars} chars`}>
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
                  {t("output.contextLegend")}
                </p>
              </div>
            )}

            {tab === "log" && (
              <pre className="pre">
                {logs.map((l) => `${l.t}  ${l.text}`).join("\n") || t("output.emptyLog")}
              </pre>
            )}
          </section>
        </div>
      </div>
      )}

      {/* ── 世界状态（顶级 Tab） ─────────────────────────────────── */}
      {topTab === "world" && (
      <section className="card">
        <h2>
          {t("world.title")}
          {world && <span className="badge">{t("world.currentChapter", { n: world.currentChapter })}</span>}
        </h2>

        {!world && <span className="muted">{t("world.loading")}</span>}

        {world && (
          <div className="world-grid">
            {/* 角色 */}
            <div>
              <div className="world-title">{t("world.characters", { n: world.characters.length })}</div>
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
                        ? t("world.active")
                        : c.freshness === "cooling"
                          ? t("world.cooling")
                          : t("world.absent")}
                    </span>
                    <span className="spacer" />
                    <button
                      className="btn mini"
                      onClick={() => (editing === c.id ? setEditing(null) : startEdit(c))}
                      type="button"
                    >
                      {editing === c.id ? t("world.cancel") : t("world.edit")}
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
                      <AutoTextarea
                        className="mono"
                        minHeight={80}
                        maxHeight={220}
                        value={editKnows}
                        onChange={(e) => setEditKnows(e.target.value)}
                      />

                      <button
                        className="btn primary mini"
                        style={{ marginTop: 8 }}
                        type="button"
                        onClick={() => void saveEdit(c.id)}
                      >
                        {t("world.save")}
                      </button>
                    </div>
                  ) : (
                    <>
                      {c.goal && (
                        <div className="world-kv">
                          <span className="muted">{t("world.goal")}</span>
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
              <div className="world-title">{t("world.threads", { n: world.threads.length })}</div>
              {world.threads.map((th) => (
                <div key={th.id} className="world-item">
                  <div className="world-head">
                    <strong>{th.title}</strong>
                    {th.overdue && <span className="badge err">{t("world.overdue")}</span>}
                    <span className="spacer" />
                    <button
                      className="btn mini"
                      type="button"
                      onClick={() => {
                        if (window.confirm(`${t("world.delete")} 「${th.title}」?`)) {
                          void act({ action: "delete-thread", id: th.id });
                        }
                      }}
                    >
                      {t("world.delete")}
                    </button>
                  </div>
                  <div className="hint">
                    {th.status}
                    {th.plantedChapter ? ` · #${th.plantedChapter}` : ""}
                    {th.actualPayoffChapter
                      ? ` → #${th.actualPayoffChapter}`
                      : th.plannedPayoffChapter
                        ? ` → plan #${th.plannedPayoffChapter}`
                        : ""}
                  </div>
                </div>
              ))}
            </div>

            {/* 情境 */}
            <div>
              <div className="world-title">{t("world.memories", { n: world.memories.length })}</div>
              {world.memories.length === 0 && (
                <div className="hint">{t("world.noMemories")}</div>
              )}
              {world.memories.map((m) => (
                <div key={m.id} className="world-item">
                  <div className="world-head">
                    <span>{m.subject}</span>
                    <span className="muted" style={{ fontSize: 11 }}>
                      {m.age === 0 ? "0 ch" : `-${m.age} ch`}
                      {m.hits > 1 ? ` · ×${m.hits}` : ""}
                    </span>
                    {m.candidate && <span className="badge warn">{t("world.candidate")}</span>}
                  </div>
                  <div className="world-text">{m.text}</div>
                  <div className="row" style={{ marginTop: 6 }}>
                    <button
                      className={"btn mini " + (m.candidate ? "primary" : "")}
                      type="button"
                      onClick={() => void act({ action: "promote-memory", id: m.id })}
                    >
                      {t("world.promote")}
                    </button>
                    <button
                      className="btn mini"
                      type="button"
                      onClick={() => void act({ action: "discard-memory", id: m.id })}
                    >
                      {t("world.discard")}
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
              {t("world.staleTitle")}
            </span>
            {world.staleChapters.map((c) => (
              <div key={c.id} className="world-kv" style={{ gridTemplateColumns: "1fr auto" }}>
                <span>
                  #{c.idx} 《{c.title}》 · {c.stale_reason}
                </span>
                <button
                  className="btn mini"
                  type="button"
                  onClick={() => void act({ action: "clear-stale", chapterId: c.id })}
                >
                  {t("world.ackStale")}
                </button>
              </div>
            ))}
          </div>
        )}

        {world && world.recentEdits.length > 0 && (
          <div style={{ marginTop: 12, borderTop: "1px solid var(--border)", paddingTop: 8 }}>
            <span className="hint">{t("world.recentEdits")}</span>
            <span className="hint" style={{ color: "var(--text)" }}>
              {world.recentEdits
                .map((e) => `${e.action}(${e.target_type}) ${e.created_at.slice(5, 16).replace("T", " ")}`)
                .join(" · ")}
            </span>
          </div>
        )}
      </section>
      )}
    </main>
  );
}
