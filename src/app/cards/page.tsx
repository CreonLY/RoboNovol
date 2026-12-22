"use client";

import { useCallback, useEffect, useState } from "react";
import type {
  AnyCard,
  CustomBenchmarkInput,
  SceneType,
  StructureCard,
  StyleBenchmarkResult,
  StyleCard,
} from "@/lib/cards/schema";
import { SCENE_TYPES, SCENE_TYPE_LABELS } from "@/lib/cards/schema";
import {
  MODEL_FAMILIES,
  MODEL_FAMILY_LABELS,
  type FeedFormat,
  type ModelFamily,
} from "@/lib/slop/schema";
import type { MergeLogEntry } from "@/lib/project/manifest";
import { ThemeToggle } from "../ThemeToggle";
import { AutoTextarea } from "../AutoTextarea";
import { BrandLogo } from "../BrandLogo";
import { useI18n } from "@/lib/i18n";

type CardListItem = {
  serialNumber: string;
  kind: "style" | "structure";
  id: string;
  version: string;
  name: string;
  author: string;
  origin: string;
  filePath: string;
  updatedAt: string;
  card: AnyCard;
};

type Binding = {
  cardSerial: string;
  kind: "style" | "structure";
  slot: "primary" | "secondary";
  weight: number;
};

type MergePreview = {
  constraints: Array<{ id: string; name: string; scope: string; severity: string; onViolation: string }>;
  mergeLog: MergeLogEntry[];
  warnings: string[];
};

type Snapshot = {
  cards: CardListItem[];
  bindings: Binding[];
  mergePreview: MergePreview | null;
  defaultBenchmarks: CustomBenchmarkInput[];
};

type Quirk = { text: string; hits: number; totalWindows: number };

type SlopFeedView = {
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

type SlopSnapshot = {
  feeds: SlopFeedView[];
  whitelist: string[];
  draftModel: string;
  polishModel: string;
  activeFamily: ModelFamily;
  activePacks: Array<{
    feedId: string;
    name: string;
    modelFamily: ModelFamily;
    versionTs: string;
    lexicalCount: number;
    patternCount: number;
  }>;
};

export default function CardsWorkshopPage() {
  const { t } = useI18n();
  const [snap, setSnap] = useState<Snapshot | null>(null);
  const [slopSnap, setSlopSnap] = useState<SlopSnapshot | null>(null);
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState("");
  const [tab, setTab] = useState<"editor" | "benchmark" | "merge" | "slop">("editor");

  // 去 AI 味外部 Feed 订阅表单
  const [feedName, setFeedName] = useState("");
  const [feedUrl, setFeedUrl] = useState("");
  const [feedFormat, setFeedFormat] = useState<FeedFormat>("json-pack");
  const [feedFamily, setFeedFamily] = useState<ModelFamily>("generic");
  const [whitelistText, setWhitelistText] = useState("");

  // 上传与编译表单
  const [rawText, setRawText] = useState("");
  const [sourceTitle, setSourceTitle] = useState("");
  const [cardId, setCardId] = useState("style-custom");
  const [version, setVersion] = useState("1.0.0");
  const [cardName, setCardName] = useState("自定义风格卡");
  const [author, setAuthor] = useState("local");
  const [maxWindows, setMaxWindows] = useState(4);

  // 当前在清洗台编辑的卡片草案
  const [draft, setDraft] = useState<AnyCard | null>(null);
  const [quirks, setQuirks] = useState<Quirk[]>([]);
  const [quorumInfo, setQuorumInfo] = useState("");
  const [overwrite, setOverwrite] = useState(false);
  const [newDevice, setNewDevice] = useState("");
  const [newBanned, setNewBanned] = useState("");

  // 试金石自定义输入（UI 硬限制 600 字，目标试写 150~500 字）
  const [useCustomBench, setUseCustomBench] = useState(false);
  const [customTitle, setCustomTitle] = useState("自定义试写场景");
  const [customScene, setCustomScene] = useState<SceneType>("TENSION");
  const [customOutline, setCustomOutline] = useState("");
  const [customTargetChars, setCustomTargetChars] = useState(300);
  const [benchResults, setBenchResults] = useState<StyleBenchmarkResult[]>([]);

  const load = useCallback(async () => {
    const [cardsRes, slopRes] = await Promise.all([fetch("/api/cards"), fetch("/api/slop")]);
    if (cardsRes.ok) {
      setSnap((await cardsRes.json()) as Snapshot);
    }
    if (slopRes.ok) {
      const s = (await slopRes.json()) as SlopSnapshot;
      setSlopSnap(s);
      setWhitelistText(s.whitelist.join("\n"));
    }
  }, []);

  const postSlop = async (body: Record<string, unknown>) => {
    const res = await fetch("/api/slop", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(body),
    });
    const data = (await res.json()) as Record<string, unknown>;
    if (!res.ok) {
      const issues = Array.isArray(data.issues) ? `（${(data.issues as string[]).join("；")}）` : "";
      throw new Error(`${String(data.error ?? res.status)}${issues}`);
    }
    if (data.snapshot) {
      const s = data.snapshot as SlopSnapshot;
      setSlopSnap(s);
      setWhitelistText(s.whitelist.join("\n"));
    }
    return data;
  };

  const addFeed = async () => {
    if (!feedName.trim() || !feedUrl.trim()) {
      setNotice("请填写规则源名称与 GitHub Raw URL");
      return;
    }
    setBusy(true);
    try {
      const data = await postSlop({
        action: "add-feed",
        name: feedName.trim(),
        url: feedUrl.trim(),
        format: feedFormat,
        modelFamily: feedFamily,
        domain: "fiction",
      });
      const sync = data.sync as { status: string; error?: string; rejectedPatterns?: string[] };
      setFeedName("");
      setFeedUrl("");
      setNotice(
        sync.status === "fallback"
          ? `已添加规则源，但首次拉取失败（${sync.error}），稍后可重试同步`
          : `规则源已订阅并入库最新时间戳版本${sync.rejectedPatterns?.length ? `（跳过不安全正则 ${sync.rejectedPatterns.length} 条）` : ""}`,
      );
    } catch (e) {
      setNotice(`添加失败：${e instanceof Error ? e.message : String(e)}`);
    } finally {
      setBusy(false);
    }
  };

  const syncFeed = async (feedId: string) => {
    setBusy(true);
    try {
      const data = await postSlop({ action: "sync-feed", feedId });
      const sync = data.sync as { status: string; versionTs?: string; error?: string };
      setNotice(
        sync.status === "updated"
          ? `同步成功，已落盘新版本 ${sync.versionTs}`
          : sync.status === "not-modified"
            ? "远端内容无变化，保持当前活跃版本"
            : `远端拉取失败（${sync.error}），已自动回退使用本地历史版本 ${sync.versionTs ?? "无"}`,
      );
    } catch (e) {
      setNotice(`同步失败：${e instanceof Error ? e.message : String(e)}`);
    } finally {
      setBusy(false);
    }
  };

  const saveWhitelist = async () => {
    setBusy(true);
    try {
      const words = whitelistText
        .split(/[\n,，、]+/)
        .map((s) => s.trim())
        .filter(Boolean);
      await postSlop({ action: "save-whitelist", words });
      setNotice(`项目白名单已保存（共 ${words.length} 词）`);
    } catch (e) {
      setNotice(`白名单保存失败：${e instanceof Error ? e.message : String(e)}`);
    } finally {
      setBusy(false);
    }
  };

  useEffect(() => {
    void load();
  }, [load]);

  const post = async (body: Record<string, unknown>) => {
    const res = await fetch("/api/cards", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(body),
    });
    const data = (await res.json()) as Record<string, unknown>;
    if (!res.ok) {
      const issues = Array.isArray(data.issues) ? `（${(data.issues as string[]).join("；")}）` : "";
      throw new Error(`${String(data.error ?? res.status)}${issues}`);
    }
    return data;
  };

  const handleUploadSample = async (file: File | undefined) => {
    if (!file) return;
    const text = await file.text();
    setRawText(text);
    const stem = file.name.replace(/\.[^.]+$/, "");
    setSourceTitle(stem);
    setCardName(`${stem.slice(0, 16)}·样卡`);
    setNotice(`已载入「${file.name}」，共 ${text.replace(/\s/g, "").length.toLocaleString()} 字`);
  };

  const compileCard = async (kind: "style" | "structure") => {
    if (rawText.trim().length < 120) {
      setNotice("请先上传或粘贴至少 120 字的样文");
      return;
    }
    setBusy(true);
    setNotice(`正在跨章编译${kind === "style" ? "风格卡" : "结构卡"}（Map-Reduce 共识抽取）…`);
    try {
      const data = await post({
        action: kind === "style" ? "compile-style" : "compile-structure",
        rawText,
        id: cardId.trim(),
        version: version.trim(),
        name: cardName.trim(),
        author: author.trim() || "local",
        sourceTitle,
        maxWindows,
      });
      const compiled = data.draftCard as AnyCard;
      setDraft(compiled);
      setTab("editor");
      if (kind === "style") {
        setQuirks((data.quarantinedQuirks as Quirk[]) ?? []);
        const st = data.stats as { windowsSampled: number; chapterCount: number };
        setQuorumInfo(
          `采样 ${st.windowsSampled} 窗（共 ${st.chapterCount} 章）· 共识门槛 ≥${String(data.quorum)} 窗`,
        );
        setBenchResults([]);
      } else {
        setQuirks([]);
        const rs = data.reductionStats as { sampleCount: number; beatsRange: [number, number] };
        setQuorumInfo(
          `反编译 ${rs.sampleCount} 章 AST · 推导出拍数区间 ${rs.beatsRange[0]}~${rs.beatsRange[1]}`,
        );
      }
      setNotice("草案编译完成，请在右侧清洗台审核后保存");
    } catch (e) {
      setNotice(`编译失败：${e instanceof Error ? e.message : String(e)}`);
    } finally {
      setBusy(false);
    }
  };

  const saveDraft = async () => {
    if (!draft) return;
    setBusy(true);
    try {
      const toSave =
        draft.kind === "style" && benchResults.length > 0
          ? { ...draft, benchmarks: benchResults }
          : draft;
      const data = await post({ action: "save", card: toSave, overwrite });
      const warns = (data.warnings as string[]) ?? [];
      setDraft(data.card as AnyCard);
      setSnap(data.snapshot as Snapshot);
      setNotice(
        `已双写保存至 cards/${String(data.filePath)} 及 SQLite` +
          (warns.length ? `（告警：${warns.join("；")}）` : ""),
      );
    } catch (e) {
      setNotice(`保存失败：${e instanceof Error ? e.message : String(e)}`);
    } finally {
      setBusy(false);
    }
  };

  const importExternalJson = async (file: File | undefined) => {
    if (!file) return;
    setBusy(true);
    try {
      const parsed = JSON.parse(await file.text()) as unknown;
      const data = await post({ action: "save", card: parsed, overwrite: false, external: true });
      const warns = (data.warnings as string[]) ?? [];
      setDraft(data.card as AnyCard);
      setSnap(data.snapshot as Snapshot);
      setNotice(
        `外部卡片已通过安全校验并导入（cards/${String(data.filePath)}）` +
          (warns.length ? `。安全提示：${warns.join("；")}` : ""),
      );
    } catch (e) {
      setNotice(`导入被拒绝：${e instanceof Error ? e.message : String(e)}`);
    } finally {
      setBusy(false);
    }
  };

  const runBenchmark = async () => {
    if (!draft || draft.kind !== "style") return;
    if (useCustomBench && (customOutline.trim().length < 20 || customOutline.trim().length > 600)) {
      setNotice("自定义试金石大纲需控制在 20~600 字之间");
      return;
    }
    setBusy(true);
    setNotice("正在运行试金石 A/B 对照（裸跑基线 vs 挂卡试写）…");
    try {
      const body: Record<string, unknown> = { action: "benchmark", card: draft };
      if (useCustomBench) {
        body.customBenchmarks = [
          {
            id: "custom-1",
            title: customTitle.trim() || "自定义场景",
            sceneType: customScene,
            outline: customOutline.trim(),
            targetChars: customTargetChars,
          },
        ];
      }
      const data = await post(body);
      const results = data.results as StyleBenchmarkResult[];
      setBenchResults(results);
      setDraft({ ...draft, benchmarks: results });
      setNotice(`试金石完成（共 ${results.length} 组对照），可保存卡片将样张一并随卡分享`);
    } catch (e) {
      setNotice(`试金石失败：${e instanceof Error ? e.message : String(e)}`);
    } finally {
      setBusy(false);
    }
  };

  const bindCard = async (cardSerial: string, slot: "primary" | "secondary") => {
    setBusy(true);
    try {
      const data = await post({ action: "bind", cardSerial, slot });
      const warns = (data.warnings as string[]) ?? [];
      setSnap(data.snapshot as Snapshot);
      setNotice(
        `已挂载为${slot === "primary" ? "主卡" : "副卡"}` +
          (warns.length ? `（提示：${warns.join("；")}）` : ""),
      );
    } catch (e) {
      setNotice(`挂载失败：${e instanceof Error ? e.message : String(e)}`);
    } finally {
      setBusy(false);
    }
  };

  const unbind = async (kind: "style" | "structure", slot: "primary" | "secondary") => {
    setBusy(true);
    try {
      const data = await post({ action: "unbind", kind, slot });
      setSnap(data.snapshot as Snapshot);
      setNotice("已卸下卡片");
    } finally {
      setBusy(false);
    }
  };

  const removeCard = async (serialNumber: string) => {
    setBusy(true);
    try {
      const data = await post({ action: "delete", serialNumber });
      setSnap(data.snapshot as Snapshot);
      if (draft?.serialNumber === serialNumber) setDraft(null);
      setNotice("卡片已从 SQLite 与 cards/ 目录删除");
    } catch (e) {
      setNotice(`删除失败：${e instanceof Error ? e.message : String(e)}`);
    } finally {
      setBusy(false);
    }
  };

  const syncDisk = async () => {
    setBusy(true);
    try {
      const data = await post({ action: "sync-disk" });
      setSnap(data.snapshot as Snapshot);
      const skipped = (data.skipped as string[]) ?? [];
      setNotice(
        `磁盘同步完成：入库 ${String(data.synced)} 张` +
          (skipped.length ? `，跳过 ${skipped.length} 张` : ""),
      );
    } catch (e) {
      setNotice(`同步失败：${e instanceof Error ? e.message : String(e)}`);
    } finally {
      setBusy(false);
    }
  };

  const exportCardJson = (card: AnyCard) => {
    const blob = new Blob([JSON.stringify(card, null, 2)], { type: "application/json" });
    const url = URL.createObjectURL(blob);
    const a = document.createElement("a");
    a.href = url;
    a.download = `${card.id}@${card.version}.${card.kind}card.json`;
    a.click();
    URL.revokeObjectURL(url);
  };

  const isBound = (serial: string, slot: "primary" | "secondary") =>
    snap?.bindings.some((b) => b.cardSerial === serial && b.slot === slot) ?? false;

  const updateStyleDraft = (patch: Partial<StyleCard>) => {
    if (!draft || draft.kind !== "style") return;
    setDraft({ ...draft, ...patch });
  };

  const updateStructDraft = (patch: Partial<StructureCard>) => {
    if (!draft || draft.kind !== "structure") return;
    setDraft({ ...draft, ...patch });
  };

  const activeTabLabel =
    tab === "editor"
      ? t("cards.tabEditor")
      : tab === "benchmark"
        ? t("cards.tabBenchmark")
        : tab === "merge"
          ? t("cards.tabMerge")
          : t("cards.tabSlop");

  return (
    <main className="app">
      <div className="sticky-header">
        <header className="topbar">
          <h1>
            <BrandLogo suffix={t("cards.title")} href="/" />
          </h1>
          <span className="sub">{t("cards.subtitle")}</span>
          <span className="spacer" />
          <button className="btn" disabled={busy} onClick={syncDisk}>
            {t("cards.syncDisk")}
          </button>
          <a className="btn" href="/bible">
            {t("nav.bible")}
          </a>
          <a className="btn" href="/settings">
            {t("nav.settings")}
          </a>
          <ThemeToggle />
          <a className="btn primary" href="/">
            {t("nav.backWorkbench")}
          </a>
        </header>

        <nav className="breadcrumb-bar" aria-label="Breadcrumb">
          <a href="/" style={{ color: "inherit", textDecoration: "none" }}>
            {t("app.name")}
          </a>
          <span>/</span>
          <span>{t("nav.cards")}</span>
          <span>/</span>
          <span className="crumb-active">{activeTabLabel}</span>
          <span className="spacer" />
          {notice && <span className="badge warn">{notice}</span>}
        </nav>
      </div>

      <div className="grid">
        {/* ── 左列（随屏浮动固定）：上传编译 + 卡片库 ────────────── */}
        <div className="col sticky-sidebar">
          <section className="card">
            <h2>
              {t("cards.uploadTitle")}
              <span className="badge">
                {rawText ? `${rawText.replace(/\s/g, "").length.toLocaleString()} 字` : "未载入"}
              </span>
            </h2>

            <div className="field">
              <label>上传 TXT / MD 文件（或直接在下方粘贴）</label>
              <input
                type="file"
                accept=".txt,.md,text/plain,text/markdown"
                onChange={(e) => void handleUploadSample(e.target.files?.[0])}
              />
            </div>

            <div className="field">
              <label>样文内容（支持多章成书，自动分层抽样）</label>
              <AutoTextarea
                minHeight={96}
                maxHeight={220}
                value={rawText}
                onChange={(e) => setRawText(e.target.value)}
                placeholder="粘贴若干章或上传整本 TXT（≥120 字）…"
              />
            </div>

            <div className="row" style={{ gap: 8 }}>
              <div className="field" style={{ flex: 2 }}>
                <label>卡片 ID（slug）</label>
                <input value={cardId} onChange={(e) => setCardId(e.target.value)} />
              </div>
              <div className="field" style={{ flex: 1 }}>
                <label>手动版本号</label>
                <input value={version} onChange={(e) => setVersion(e.target.value)} />
              </div>
            </div>

            <div className="row" style={{ gap: 8 }}>
              <div className="field" style={{ flex: 2 }}>
                <label>卡片名称</label>
                <input value={cardName} onChange={(e) => setCardName(e.target.value)} />
              </div>
              <div className="field" style={{ flex: 1 }}>
                <label>采样窗数</label>
                <input
                  type="number"
                  min={1}
                  max={10}
                  value={maxWindows}
                  onChange={(e) => setMaxWindows(Number(e.target.value) || 4)}
                />
              </div>
            </div>

            <div className="field">
              <label>作者署名</label>
              <input value={author} onChange={(e) => setAuthor(e.target.value)} />
            </div>

            <div className="row" style={{ gap: 8 }}>
              <button
                className="btn primary"
                disabled={busy}
                onClick={() => void compileCard("style")}
              >
                {t("cards.compileStyle")}
              </button>
              <button
                className="btn"
                disabled={busy}
                onClick={() => void compileCard("structure")}
              >
                {t("cards.compileStruct")}
              </button>
            </div>
          </section>

          <section className="card">
            <h2>
              {t("cards.importTitle")}
              <span className="badge ok">防注入沙箱</span>
            </h2>
            <div className="field" style={{ marginBottom: 0 }}>
              <label>选择 .json 卡片文件（外部结构卡 block 权限自动降级 warn）</label>
              <input
                type="file"
                accept=".json,application/json"
                onChange={(e) => void importExternalJson(e.target.files?.[0])}
              />
            </div>
          </section>

          <section className="card">
            <h2>
              {t("cards.libraryTitle")}
              <span className="badge">{snap?.cards.length ?? 0}</span>
            </h2>

            {!snap || snap.cards.length === 0 ? (
              <p className="sub">暂无入库卡片。请从上方编译或导入。</p>
            ) : (
              <div style={{ display: "flex", flexDirection: "column", gap: 10 }}>
                {snap.cards.map((item) => {
                  const primary = isBound(item.serialNumber, "primary");
                  const secondary = isBound(item.serialNumber, "secondary");
                  return (
                    <div
                      key={item.serialNumber}
                      style={{
                        border: "1px solid var(--border)",
                        borderRadius: 8,
                        padding: 10,
                        background: "var(--panel-2)",
                      }}
                    >
                      <div className="row" style={{ justifyContent: "space-between", gap: 6 }}>
                        <strong>
                          {item.name}{" "}
                          <span className="badge">
                            {item.kind === "style" ? "风格" : "结构"}
                          </span>
                        </strong>
                        <span className="badge">v{item.version}</span>
                      </div>
                      <div className="sub" style={{ fontSize: 11, margin: "4px 0 8px" }}>
                        {item.id} · SN:{item.serialNumber.slice(0, 8)} · {item.filePath}
                      </div>
                      <div className="row" style={{ gap: 6, flexWrap: "wrap" }}>
                        <button
                          className="btn"
                          onClick={() => {
                            setDraft(item.card);
                            setQuirks([]);
                            setQuorumInfo(`已加载入库卡片 SN:${item.serialNumber.slice(0, 8)}`);
                            if (item.card.kind === "style") {
                              setBenchResults(item.card.benchmarks ?? []);
                            }
                            setTab("editor");
                          }}
                        >
                          查看/编辑
                        </button>
                        {primary ? (
                          <button
                            className="btn"
                            disabled={busy}
                            onClick={() => void unbind(item.kind, "primary")}
                          >
                            ✓ 主卡(卸下)
                          </button>
                        ) : (
                          <button
                            className="btn primary"
                            disabled={busy}
                            onClick={() => void bindCard(item.serialNumber, "primary")}
                          >
                            设为主卡
                          </button>
                        )}
                        {item.kind === "style" &&
                          (secondary ? (
                            <button
                              className="btn"
                              disabled={busy}
                              onClick={() => void unbind("style", "secondary")}
                            >
                              ✓ 副卡(卸下)
                            </button>
                          ) : (
                            <button
                              className="btn"
                              disabled={busy}
                              onClick={() => void bindCard(item.serialNumber, "secondary")}
                            >
                              设为副卡
                            </button>
                          ))}
                        <button className="btn" onClick={() => exportCardJson(item.card)}>
                          导出
                        </button>
                        <button
                          className="btn"
                          disabled={busy}
                          onClick={() => void removeCard(item.serialNumber)}
                        >
                          删除
                        </button>
                      </div>
                    </div>
                  );
                })}
              </div>
            )}
          </section>
        </div>

        {/* ── 右列：清洗台 / 试金石 / 合并日志 ─────────────────────── */}
        <div className="col">
          <section className="card">
            <div className="row" style={{ gap: 8, marginBottom: 14 }}>
              <button
                className={"btn " + (tab === "editor" ? "primary" : "")}
                onClick={() => setTab("editor")}
              >
                {t("cards.tabEditor")}
              </button>
              <button
                className={"btn " + (tab === "benchmark" ? "primary" : "")}
                onClick={() => setTab("benchmark")}
              >
                {t("cards.tabBenchmark")}
              </button>
              <button
                className={"btn " + (tab === "merge" ? "primary" : "")}
                onClick={() => setTab("merge")}
              >
                {t("cards.tabMerge")} ({snap?.mergePreview?.constraints.length ?? 0})
              </button>
              <button
                className={"btn " + (tab === "slop" ? "primary" : "")}
                onClick={() => setTab("slop")}
              >
                {t("cards.tabSlop")} ({slopSnap?.feeds.length ?? 0})
              </button>
            </div>

            {/* ── TAB 1: HITL 清洗台 ── */}
            {tab === "editor" && (
              <>
                {!draft ? (
                  <p className="sub">
                    请在左侧上传样文编译新卡片，或点击已有卡片的「查看/编辑」。
                  </p>
                ) : (
                  <div style={{ display: "flex", flexDirection: "column", gap: 14 }}>
                    <div className="row" style={{ justifyContent: "space-between", flexWrap: "wrap", gap: 8 }}>
                      <div>
                        <strong>{draft.meta.name}</strong>{" "}
                        <span className="badge">
                          {draft.kind === "style" ? "StyleCard" : "StructureCard"}
                        </span>{" "}
                        <span className="badge">UUID: {draft.serialNumber}</span>
                      </div>
                      {quorumInfo && <span className="sub">{quorumInfo}</span>}
                    </div>

                    <div className="row" style={{ gap: 8 }}>
                      <div className="field" style={{ flex: 2 }}>
                        <label>逻辑 ID</label>
                        <input
                          value={draft.id}
                          onChange={(e) => setDraft({ ...draft, id: e.target.value })}
                        />
                      </div>
                      <div className="field" style={{ flex: 1 }}>
                        <label>手动版本号 (semver)</label>
                        <input
                          value={draft.version}
                          onChange={(e) => setDraft({ ...draft, version: e.target.value })}
                        />
                      </div>
                      <div className="field" style={{ flex: 2 }}>
                        <label>显示名称</label>
                        <input
                          value={draft.meta.name}
                          onChange={(e) =>
                            setDraft({ ...draft, meta: { ...draft.meta, name: e.target.value } })
                          }
                        />
                      </div>
                    </div>

                    {draft.kind === "style" ? (
                      <>
                        {/* DNA 区间 */}
                        <div>
                          <h3 style={{ fontSize: 13, margin: "0 0 8px", color: "var(--muted)" }}>
                            客观风格 DNA（纯代码统计，运行时只告警不阻断）
                          </h3>
                          <div className="row" style={{ gap: 8 }}>
                            <div className="field" style={{ flex: 1 }}>
                              <label>句均字数下限</label>
                              <input
                                type="number"
                                step="0.5"
                                value={draft.dna.avgSentenceChars[0]}
                                onChange={(e) =>
                                  updateStyleDraft({
                                    dna: {
                                      ...draft.dna,
                                      avgSentenceChars: [
                                        Number(e.target.value),
                                        draft.dna.avgSentenceChars[1],
                                      ],
                                    },
                                  })
                                }
                              />
                            </div>
                            <div className="field" style={{ flex: 1 }}>
                              <label>句均字数上限</label>
                              <input
                                type="number"
                                step="0.5"
                                value={draft.dna.avgSentenceChars[1]}
                                onChange={(e) =>
                                  updateStyleDraft({
                                    dna: {
                                      ...draft.dna,
                                      avgSentenceChars: [
                                        draft.dna.avgSentenceChars[0],
                                        Number(e.target.value),
                                      ],
                                    },
                                  })
                                }
                              />
                            </div>
                            <div className="field" style={{ flex: 1 }}>
                              <label>对话占比下限</label>
                              <input
                                type="number"
                                step="0.05"
                                min={0}
                                max={1}
                                value={draft.dna.dialogueRatio[0]}
                                onChange={(e) =>
                                  updateStyleDraft({
                                    dna: {
                                      ...draft.dna,
                                      dialogueRatio: [
                                        Number(e.target.value),
                                        draft.dna.dialogueRatio[1],
                                      ],
                                    },
                                  })
                                }
                              />
                            </div>
                            <div className="field" style={{ flex: 1 }}>
                              <label>对话占比上限</label>
                              <input
                                type="number"
                                step="0.05"
                                min={0}
                                max={1}
                                value={draft.dna.dialogueRatio[1]}
                                onChange={(e) =>
                                  updateStyleDraft({
                                    dna: {
                                      ...draft.dna,
                                      dialogueRatio: [
                                        draft.dna.dialogueRatio[0],
                                        Number(e.target.value),
                                      ],
                                    },
                                  })
                                }
                              />
                            </div>
                            <div className="field" style={{ flex: 1 }}>
                              <label>段长上限(P90)</label>
                              <input
                                type="number"
                                value={draft.dna.paragraphMaxChars}
                                onChange={(e) =>
                                  updateStyleDraft({
                                    dna: {
                                      ...draft.dna,
                                      paragraphMaxChars: Number(e.target.value) || 90,
                                    },
                                  })
                                }
                              />
                            </div>
                          </div>
                        </div>

                        {/* 跨章共识通则 */}
                        <div>
                          <h3 style={{ fontSize: 13, margin: "0 0 8px", color: "var(--muted)" }}>
                            可执行技法（通则 · {draft.devices.length}/12）
                          </h3>
                          <div style={{ display: "flex", flexDirection: "column", gap: 6 }}>
                            {draft.devices.map((d, i) => (
                              <div key={i} className="row" style={{ gap: 6 }}>
                                <input
                                  value={d}
                                  onChange={(e) => {
                                    const next = [...draft.devices];
                                    next[i] = e.target.value;
                                    updateStyleDraft({ devices: next });
                                  }}
                                />
                                <button
                                  className="btn"
                                  onClick={() =>
                                    updateStyleDraft({
                                      devices: draft.devices.filter((_, idx) => idx !== i),
                                    })
                                  }
                                >
                                  删
                                </button>
                              </div>
                            ))}
                            <div className="row" style={{ gap: 6 }}>
                              <input
                                placeholder="补充一条动作级技法（禁止空洞形容词）…"
                                value={newDevice}
                                onChange={(e) => setNewDevice(e.target.value)}
                              />
                              <button
                                className="btn"
                                onClick={() => {
                                  const t = newDevice.trim();
                                  if (!t || draft.devices.length >= 12) return;
                                  updateStyleDraft({ devices: [...draft.devices, t] });
                                  setNewDevice("");
                                }}
                              >
                                添加
                              </button>
                            </div>
                          </div>
                        </div>

                        {/* 孤例隔离区 */}
                        {quirks.length > 0 && (
                          <details
                            style={{
                              border: "1px dashed var(--warn)",
                              borderRadius: 8,
                              padding: 10,
                            }}
                          >
                            <summary style={{ cursor: "pointer", color: "var(--warn)" }}>
                              孤例隔离区（{quirks.length} 条未达跨章共识，默认不入卡，展开可人工提拔）
                            </summary>
                            <div
                              style={{
                                display: "flex",
                                flexDirection: "column",
                                gap: 6,
                                marginTop: 8,
                              }}
                            >
                              {quirks.map((q, i) => (
                                <div
                                  key={i}
                                  className="row"
                                  style={{ justifyContent: "space-between", gap: 8 }}
                                >
                                  <span style={{ fontSize: 12 }}>
                                    [{q.hits}/{q.totalWindows}窗] {q.text}
                                  </span>
                                  <button
                                    className="btn"
                                    onClick={() => {
                                      if (draft.devices.length >= 12) return;
                                      updateStyleDraft({ devices: [...draft.devices, q.text] });
                                      setQuirks(quirks.filter((_, idx) => idx !== i));
                                    }}
                                  >
                                    + 提拔
                                  </button>
                                </div>
                              ))}
                            </div>
                          </details>
                        )}

                        {/* 禁用词 */}
                        <div>
                          <h3 style={{ fontSize: 13, margin: "0 0 8px", color: "var(--muted)" }}>
                            禁用词黑名单（{draft.banned.length}）
                          </h3>
                          <div className="row" style={{ gap: 6, flexWrap: "wrap", marginBottom: 6 }}>
                            {draft.banned.map((w, i) => (
                              <span key={i} className="badge" style={{ cursor: "pointer" }} onClick={() =>
                                updateStyleDraft({ banned: draft.banned.filter((_, idx) => idx !== i) })
                              }>
                                {w} ×
                              </span>
                            ))}
                          </div>
                          <div className="row" style={{ gap: 6 }}>
                            <input
                              placeholder="添加禁用词（如：嘴角勾起）"
                              value={newBanned}
                              onChange={(e) => setNewBanned(e.target.value)}
                            />
                            <button
                              className="btn"
                              onClick={() => {
                                const w = newBanned.trim();
                                if (!w || draft.banned.includes(w)) return;
                                updateStyleDraft({ banned: [...draft.banned, w] });
                                setNewBanned("");
                              }}
                            >
                              添加
                            </button>
                          </div>
                        </div>

                        {/* 脱敏样段库 */}
                        <div>
                          <h3 style={{ fontSize: 13, margin: "0 0 8px", color: "var(--muted)" }}>
                            脱敏场景样段（每段硬上限 350 字，防抄袭/串戏）
                          </h3>
                          <div style={{ display: "flex", flexDirection: "column", gap: 10 }}>
                            {draft.exemplars.map((ex, i) => (
                              <div
                                key={i}
                                style={{
                                  border: "1px solid var(--border)",
                                  borderRadius: 8,
                                  padding: 10,
                                }}
                              >
                                <div className="row" style={{ justifyContent: "space-between", gap: 8, marginBottom: 6 }}>
                                  <select
                                    style={{ width: 160 }}
                                    value={ex.sceneType}
                                    onChange={(e) => {
                                      const next = [...draft.exemplars];
                                      next[i] = { ...ex, sceneType: e.target.value as SceneType };
                                      updateStyleDraft({ exemplars: next });
                                    }}
                                  >
                                    {SCENE_TYPES.map((st) => (
                                      <option key={st} value={st}>
                                        {st} · {SCENE_TYPE_LABELS[st]}
                                      </option>
                                    ))}
                                  </select>
                                  <span className="sub">{ex.text.length} / 350 字</span>
                                  <button
                                    className="btn"
                                    disabled={draft.exemplars.length <= 1}
                                    onClick={() =>
                                      updateStyleDraft({
                                        exemplars: draft.exemplars.filter((_, idx) => idx !== i),
                                      })
                                    }
                                  >
                                    删除样段
                                  </button>
                                </div>
                                <AutoTextarea
                                  minHeight={76}
                                  maxHeight={200}
                                  maxLength={350}
                                  value={ex.text}
                                  onChange={(e) => {
                                    const next = [...draft.exemplars];
                                    next[i] = { ...ex, text: e.target.value };
                                    updateStyleDraft({ exemplars: next });
                                  }}
                                />
                              </div>
                            ))}
                          </div>
                        </div>
                      </>
                    ) : (
                      /* Structure Card 清洗编辑 */
                      <>
                        <div>
                          <h3 style={{ fontSize: 13, margin: "0 0 8px", color: "var(--muted)" }}>
                            章型节奏模板（{draft.chapterPatterns.length}）
                          </h3>
                          {draft.chapterPatterns.map((p, i) => (
                            <div
                              key={i}
                              style={{
                                border: "1px solid var(--border)",
                                borderRadius: 8,
                                padding: 10,
                                marginBottom: 8,
                              }}
                            >
                              <div className="row" style={{ justifyContent: "space-between" }}>
                                <strong>{p.name}</strong>
                                <span className="badge">{p.beatFlow.join(" → ")}</span>
                              </div>
                              <input
                                style={{ marginTop: 6 }}
                                value={p.guidance}
                                onChange={(e) => {
                                  const next = [...draft.chapterPatterns];
                                  next[i] = { ...p, guidance: e.target.value };
                                  updateStructDraft({ chapterPatterns: next });
                                }}
                              />
                            </div>
                          ))}
                        </div>

                        <div>
                          <h3 style={{ fontSize: 13, margin: "0 0 8px", color: "var(--muted)" }}>
                            可执行结构约束（加载时自动加前缀 {draft.id}:*）
                          </h3>
                          {draft.constraints.map((c, i) => (
                            <div
                              key={c.id}
                              style={{
                                border: "1px solid var(--border)",
                                borderRadius: 8,
                                padding: 10,
                                marginBottom: 8,
                              }}
                            >
                              <div className="row" style={{ justifyContent: "space-between", gap: 8 }}>
                                <strong>
                                  {c.id}｜{c.name}
                                </strong>
                                <div className="row" style={{ gap: 6 }}>
                                  <span className="badge">{c.enforcement.type}</span>
                                  <select
                                    style={{ width: 96 }}
                                    value={c.onViolation}
                                    onChange={(e) => {
                                      const next = [...draft.constraints];
                                      next[i] = {
                                        ...c,
                                        onViolation: e.target.value as "warn" | "rewrite" | "block",
                                      };
                                      updateStructDraft({ constraints: next });
                                    }}
                                  >
                                    <option value="warn">warn</option>
                                    <option value="rewrite">rewrite</option>
                                    <option value="block">block</option>
                                  </select>
                                  <button
                                    className="btn"
                                    disabled={draft.constraints.length <= 1}
                                    onClick={() =>
                                      updateStructDraft({
                                        constraints: draft.constraints.filter((_, idx) => idx !== i),
                                      })
                                    }
                                  >
                                    删
                                  </button>
                                </div>
                              </div>
                              <div className="sub" style={{ marginTop: 6 }}>
                                {c.statement}
                              </div>
                            </div>
                          ))}
                        </div>
                      </>
                    )}

                    <div className="row" style={{ justifyContent: "space-between", alignItems: "center", paddingTop: 8, borderTop: "1px solid var(--border)" }}>
                      <label className="row" style={{ gap: 6, width: "auto", cursor: "pointer" }}>
                        <input
                          type="checkbox"
                          style={{ width: "auto" }}
                          checked={overwrite}
                          onChange={(e) => setOverwrite(e.target.checked)}
                        />
                        <span className="sub">允许覆盖同版本（否则请递增版本号）</span>
                      </label>
                      <div className="row" style={{ gap: 8 }}>
                        <button className="btn" onClick={() => exportCardJson(draft)}>
                          {t("cards.exportJson")}
                        </button>
                        <button className="btn primary" disabled={busy} onClick={() => void saveDraft()}>
                          {t("cards.saveDual")}
                        </button>
                      </div>
                    </div>
                  </div>
                )}
              </>
            )}

            {/* ── TAB 2: 试金石 A/B 盲测 ── */}
            {tab === "benchmark" && (
              <div style={{ display: "flex", flexDirection: "column", gap: 12 }}>
                {!draft || draft.kind !== "style" ? (
                  <p className="sub">请先在左侧选择或编译一张「风格卡（StyleCard）」再运行试金石盲测。</p>
                ) : (
                  <>
                    <div className="row" style={{ justifyContent: "space-between", alignItems: "center" }}>
                      <label className="row" style={{ gap: 6, width: "auto", cursor: "pointer" }}>
                        <input
                          type="checkbox"
                          style={{ width: "auto" }}
                          checked={useCustomBench}
                          onChange={(e) => setUseCustomBench(e.target.checked)}
                        />
                        <span>使用自定义试金石大纲（关闭则使用 3 组内置白描试金石）</span>
                      </label>
                      <button className="btn primary" disabled={busy} onClick={() => void runBenchmark()}>
                        {t("cards.runBench")}
                      </button>
                    </div>

                    {useCustomBench && (
                      <div
                        style={{
                          border: "1px solid var(--border)",
                          borderRadius: 8,
                          padding: 12,
                          background: "var(--panel-2)",
                        }}
                      >
                        <div className="row" style={{ gap: 8 }}>
                          <div className="field" style={{ flex: 2 }}>
                            <label>场景标题（≤30字）</label>
                            <input
                              maxLength={30}
                              value={customTitle}
                              onChange={(e) => setCustomTitle(e.target.value)}
                            />
                          </div>
                          <div className="field" style={{ flex: 1 }}>
                            <label>场景类型</label>
                            <select
                              value={customScene}
                              onChange={(e) => setCustomScene(e.target.value as SceneType)}
                            >
                              {SCENE_TYPES.map((st) => (
                                <option key={st} value={st}>
                                  {SCENE_TYPE_LABELS[st]}
                                </option>
                              ))}
                            </select>
                          </div>
                          <div className="field" style={{ flex: 1 }}>
                            <label>试写字数（150~500）</label>
                            <input
                              type="number"
                              min={150}
                              max={500}
                              value={customTargetChars}
                              onChange={(e) => setCustomTargetChars(Number(e.target.value) || 300)}
                            />
                          </div>
                        </div>
                        <div className="field" style={{ marginBottom: 0 }}>
                          <label>
                            自定义白描大纲（20~600 字，当前 {customOutline.length}/600）
                          </label>
                          <AutoTextarea
                            minHeight={80}
                            maxHeight={220}
                            maxLength={600}
                            value={customOutline}
                            onChange={(e) => setCustomOutline(e.target.value)}
                            placeholder="输入一段中性白描事件（不含原著设定），用于肉眼对比裸跑与挂卡效果…"
                          />
                        </div>
                      </div>
                    )}

                    {benchResults.length === 0 ? (
                      <p className="sub">尚无试金石对照结果。点击右上角运行后，将在下方左右并排展示裸跑 vs 挂卡对比。</p>
                    ) : (
                      benchResults.map((b) => (
                        <div
                          key={b.id}
                          style={{
                            border: "1px solid var(--border)",
                            borderRadius: 8,
                            padding: 12,
                          }}
                        >
                          <div className="row" style={{ justifyContent: "space-between", marginBottom: 8 }}>
                            <strong>
                              {b.title} <span className="badge">{SCENE_TYPE_LABELS[b.sceneType]}</span>
                            </strong>
                            <span className="sub">
                              DNA 吻合分：裸跑 {b.baselineScore} → 挂卡{" "}
                              <strong style={{ color: "var(--ok)" }}>{b.styledScore}</strong>
                            </span>
                          </div>
                          <div className="sub" style={{ fontSize: 12, marginBottom: 10 }}>
                            大纲：{b.outline}
                          </div>
                          <div
                            style={{
                              display: "grid",
                              gridTemplateColumns: "1fr 1fr",
                              gap: 12,
                            }}
                          >
                            <div style={{ background: "var(--panel-2)", padding: 10, borderRadius: 6 }}>
                              <div className="sub" style={{ marginBottom: 6 }}>
                                裸跑基线（无卡 · {b.baselineScore}/100）
                              </div>
                              <div style={{ whiteSpace: "pre-wrap", fontSize: 13 }}>
                                {b.baselineText}
                              </div>
                            </div>
                            <div
                              style={{
                                background: "var(--panel-2)",
                                padding: 10,
                                borderRadius: 6,
                                border: "1px solid var(--accent)",
                              }}
                            >
                              <div className="sub" style={{ marginBottom: 6, color: "var(--accent)" }}>
                                挂载本卡（{draft.meta.name} · {b.styledScore}/100）
                              </div>
                              <div style={{ whiteSpace: "pre-wrap", fontSize: 13 }}>
                                {b.styledText}
                              </div>
                            </div>
                          </div>
                        </div>
                      ))
                    )}
                  </>
                )}
              </div>
            )}

            {/* ── TAB 3: 四级约束合并日志 ── */}
            {tab === "merge" && (
              <div style={{ display: "flex", flexDirection: "column", gap: 10 }}>
                {snap?.mergePreview?.warnings.map((w, i) => (
                  <div key={i} className="badge warn">
                    ⚠ {w}
                  </div>
                ))}
                <div className="sub">
                  合并优先级：外部结构卡 &lt; 项目 constraints.json &lt; 卷 policy &lt; 章 override
                </div>
                {(snap?.mergePreview?.mergeLog ?? []).map((entry, i) => (
                  <div
                    key={i}
                    style={{
                      border: "1px solid var(--border)",
                      borderRadius: 6,
                      padding: "6px 10px",
                      fontSize: 12,
                      display: "flex",
                      justifyContent: "space-between",
                      gap: 8,
                    }}
                  >
                    <span>
                      <code>{entry.constraintId}</code>{" "}
                      <span className="badge">{entry.layer}</span>{" "}
                      <span className="badge">{entry.action}</span>
                    </span>
                    <span className="sub">{entry.detail}</span>
                  </div>
                ))}
              </div>
            )}

            {/* ── TAB 4: 去 AI 味规则库（内置 + 外部 GitHub Feed + 时间戳版本回滚）── */}
            {tab === "slop" && (
              <div style={{ display: "flex", flexDirection: "column", gap: 14 }}>
                {slopSnap && (
                  <div
                    style={{
                      border: "1px solid var(--border)",
                      borderRadius: 8,
                      padding: 10,
                      background: "var(--panel-2)",
                      fontSize: 12,
                    }}
                  >
                    <div className="row" style={{ gap: 8, flexWrap: "wrap" }}>
                      <span>
                        当前正文模型：<code>{slopSnap.draftModel}</code>（自动匹配家族：
                        <strong>{MODEL_FAMILY_LABELS[slopSnap.activeFamily]}</strong>）
                      </span>
                      <span>
                        局部润色席位（polish）：<code>{slopSnap.polishModel}</code>
                      </span>
                    </div>
                    <div className="sub" style={{ marginTop: 4 }}>
                      当前生效规则包：
                      {slopSnap.activePacks
                        .map((p) => `${p.name}（词${p.lexicalCount}/句式${p.patternCount}）`)
                        .join(" + ") || "无"}
                    </div>
                  </div>
                )}

                {/* 订阅外部 GitHub Feed */}
                <div
                  style={{
                    border: "1px solid var(--border)",
                    borderRadius: 8,
                    padding: 12,
                  }}
                >
                  <h3 style={{ fontSize: 13, margin: "0 0 8px", color: "var(--muted)" }}>
                    订阅外部 GitHub 规则源（断网或源失效时自动回退本地最新历史版本）
                  </h3>
                  <div className="row" style={{ gap: 8 }}>
                    <div className="field" style={{ flex: 1 }}>
                      <label>规则源名称</label>
                      <input
                        placeholder="如：社区中文小说去味库"
                        value={feedName}
                        onChange={(e) => setFeedName(e.target.value)}
                      />
                    </div>
                    <div className="field" style={{ width: 150 }}>
                      <label>格式适配器</label>
                      <select
                        value={feedFormat}
                        onChange={(e) => setFeedFormat(e.target.value as FeedFormat)}
                      >
                        <option value="json-pack">JSON 规则包</option>
                        <option value="markdown-list">Markdown 词表</option>
                      </select>
                    </div>
                    <div className="field" style={{ width: 150 }}>
                      <label>适用模型家族</label>
                      <select
                        value={feedFamily}
                        onChange={(e) => setFeedFamily(e.target.value as ModelFamily)}
                      >
                        {MODEL_FAMILIES.map((fam) => (
                          <option key={fam} value={fam}>
                            {MODEL_FAMILY_LABELS[fam]}
                          </option>
                        ))}
                      </select>
                    </div>
                  </div>
                  <div className="row" style={{ gap: 8 }}>
                    <div className="field grow" style={{ marginBottom: 0 }}>
                      <label>GitHub Raw URL（https://raw.githubusercontent.com/...）</label>
                      <input
                        className="mono"
                        placeholder="https://raw.githubusercontent.com/<org>/<repo>/main/slop-rules.json"
                        value={feedUrl}
                        onChange={(e) => setFeedUrl(e.target.value)}
                      />
                    </div>
                    <button
                      className="btn primary"
                      style={{ alignSelf: "flex-end" }}
                      disabled={busy}
                      onClick={() => void addFeed()}
                    >
                      订阅并拉取
                    </button>
                  </div>
                </div>

                {/* 规则源与历史时间戳版本列表 */}
                <div style={{ display: "flex", flexDirection: "column", gap: 10 }}>
                  {(slopSnap?.feeds ?? []).map((f) => (
                    <div
                      key={f.id}
                      style={{
                        border: "1px solid var(--border)",
                        borderRadius: 8,
                        padding: 10,
                        background: "var(--panel-2)",
                      }}
                    >
                      <div className="row" style={{ justifyContent: "space-between", gap: 8 }}>
                        <div>
                          <strong>{f.name}</strong>{" "}
                          <span className="badge">{MODEL_FAMILY_LABELS[f.modelFamily]}</span>{" "}
                          <span className="badge">{f.isBuiltin ? "内置" : f.format}</span>{" "}
                          <span
                            className={
                              "badge " +
                              (f.lastStatus === "error"
                                ? "err"
                                : f.enabled
                                  ? "ok"
                                  : "warn")
                            }
                          >
                            {f.enabled ? f.lastStatus : "已禁用"}
                          </span>
                        </div>
                        <div className="row" style={{ gap: 6 }}>
                          {!f.isBuiltin && (
                            <button
                              className="btn mini primary"
                              disabled={busy}
                              onClick={() => void syncFeed(f.id)}
                            >
                              同步更新
                            </button>
                          )}
                          <button
                            className="btn mini"
                            disabled={busy}
                            onClick={() =>
                              void postSlop({
                                action: "toggle-feed",
                                feedId: f.id,
                                enabled: !f.enabled,
                              })
                            }
                          >
                            {f.enabled ? "禁用" : "启用"}
                          </button>
                          {!f.isBuiltin && (
                            <button
                              className="btn mini"
                              disabled={busy}
                              onClick={() =>
                                void postSlop({ action: "delete-feed", feedId: f.id })
                              }
                            >
                              删除
                            </button>
                          )}
                        </div>
                      </div>
                      {f.url && (
                        <div className="sub mono" style={{ fontSize: 11, marginTop: 4 }}>
                          {f.url}
                        </div>
                      )}
                      {f.lastError && (
                        <div className="hint" style={{ color: "var(--warn)", marginTop: 4 }}>
                          最近拉取异常（已自动回退历史版本）：{f.lastError}
                        </div>
                      )}
                      <details style={{ marginTop: 6 }}>
                        <summary className="sub" style={{ cursor: "pointer", fontSize: 12 }}>
                          时间戳版本快照（共 {f.versions.length} 版）
                        </summary>
                        <div style={{ display: "flex", flexDirection: "column", gap: 4, marginTop: 6 }}>
                          {f.versions.map((v) => (
                            <div
                              key={v.id}
                              className="row"
                              style={{ justifyContent: "space-between", fontSize: 12 }}
                            >
                              <span>
                                <code>{v.versionTs.slice(0, 19).replace("T", " ")}</code> · 词{" "}
                                {v.lexicalCount} / 句式 {v.patternCount} · #{v.contentHash.slice(0, 8)}
                              </span>
                              {v.isActive ? (
                                <span className="badge ok">当前生效</span>
                              ) : (
                                <button
                                  className="btn mini"
                                  disabled={busy}
                                  onClick={() =>
                                    void postSlop({
                                      action: "activate-version",
                                      feedId: f.id,
                                      versionId: v.id,
                                    })
                                  }
                                >
                                  回滚到此版
                                </button>
                              )}
                            </div>
                          ))}
                        </div>
                      </details>
                    </div>
                  ))}
                </div>

                {/* 项目白名单 */}
                <div
                  style={{
                    border: "1px solid var(--border)",
                    borderRadius: 8,
                    padding: 12,
                  }}
                >
                  <h3 style={{ fontSize: 13, margin: "0 0 6px", color: "var(--muted)" }}>
                    本项目白名单（每行一个词，命中的专名或刻意用词不告警）
                  </h3>
                  <AutoTextarea
                    minHeight={76}
                    maxHeight={220}
                    value={whitelistText}
                    onChange={(e) => setWhitelistText(e.target.value)}
                    placeholder="如：止响、铜钥匙、河漂子…"
                  />
                  <button
                    className="btn"
                    style={{ marginTop: 8 }}
                    disabled={busy}
                    onClick={() => void saveWhitelist()}
                  >
                    保存白名单
                  </button>
                </div>
              </div>
            )}
          </section>
        </div>
      </div>
    </main>
  );
}
