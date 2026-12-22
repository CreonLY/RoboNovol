"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import { ThemeToggle } from "../ThemeToggle";
import { AutoTextarea } from "../AutoTextarea";
import { BrandLogo } from "../BrandLogo";
import { useI18n } from "@/lib/i18n";

type BibleCharacter = {
  name: string;
  role: string;
  goal: string;
  knows: string[];
  doesntKnow: string[];
  constraints: string[];
};

type Bible = {
  title: string;
  genre: string;
  premise: string;
  theme: string;
  readingExperience: string;
  highlights: string[];
  mainCharacters: BibleCharacter[];
};

type Arc = {
  title: string;
  goal: string;
  keyEvents: string[];
  opensThreads: string[];
  estimatedChapters: number;
};

type Volumes = { totalChapters: number; arcs: Arc[]; notes: string };

type Msg = { role: "user" | "assistant"; content: string; at?: string };

type Snapshot = {
  status: { bible: string; volumes: string };
  bible: Bible;
  volumes: Volumes | null;
  chatHistory?: Msg[];
};

type OutlineAttachment = {
  filename: string;
  content: string;
  truncated: boolean;
};

const MAX_OUTLINE_CHARS = 30000;

const EMPTY: Bible = {
  title: "",
  genre: "",
  premise: "",
  theme: "",
  readingExperience: "",
  highlights: [],
  mainCharacters: [],
};

export default function BiblePage() {
  const { t } = useI18n();
  const [snap, setSnap] = useState<Snapshot | null>(null);
  const [form, setForm] = useState<Bible>(EMPTY);
  const [activeTab, setActiveTab] = useState<"bible" | "volumes">("bible");
  const [drawerOpen, setDrawerOpen] = useState(false);
  const [messages, setMessages] = useState<Msg[]>([]);
  const [input, setInput] = useState("");
  const [attachment, setAttachment] = useState<OutlineAttachment | null>(null);
  const [missing, setMissing] = useState<string[]>([]);
  const [ready, setReady] = useState(false);
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState("");
  const chatRef = useRef<HTMLDivElement>(null);
  const fileInputRef = useRef<HTMLInputElement>(null);

  const load = useCallback(async () => {
    const res = await fetch("/api/bible");
    if (!res.ok) return;
    const data = (await res.json()) as Snapshot;
    setSnap(data);
    setForm(data.bible);
    if (Array.isArray(data.chatHistory)) {
      setMessages(data.chatHistory);
    }
  }, []);

  useEffect(() => {
    void load();
  }, [load]);

  useEffect(() => {
    const el = chatRef.current;
    if (el) el.scrollTop = el.scrollHeight;
  }, [messages, drawerOpen]);

  // 支持 ESC 键快速关闭右侧访谈抽屉
  useEffect(() => {
    if (!drawerOpen) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape") setDrawerOpen(false);
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [drawerOpen]);

  const post = async (body: Record<string, unknown>) => {
    const res = await fetch("/api/bible", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(body),
    });
    const data = (await res.json()) as Record<string, unknown>;
    if (!res.ok) throw new Error(String(data.error ?? res.status));
    return data;
  };

  const handleOutlineFile = async (file: File | undefined) => {
    if (!file) return;
    try {
      let text = await file.text();
      text = text.replace(/^\uFEFF/, "").trim();
      if (!text) {
        setNotice(`文件 ${file.name} 为空`);
        return;
      }
      const truncated = text.length > MAX_OUTLINE_CHARS;
      const content = truncated ? text.slice(0, MAX_OUTLINE_CHARS) : text;
      setAttachment({ filename: file.name, content, truncated });
      setNotice(
        truncated
          ? `已加载提纲 ${file.name}（超出 ${MAX_OUTLINE_CHARS} 字上限，已自动截断）`
          : `已加载提纲 ${file.name}（${content.length.toLocaleString()} 字），点击发送让 AI 梳理入表`,
      );
    } catch (e) {
      setNotice(e instanceof Error ? e.message : String(e));
    } finally {
      if (fileInputRef.current) fileInputRef.current.value = "";
    }
  };

  const send = async () => {
    const text = input.trim();
    if ((!text && !attachment) || busy) return;
    setBusy(true);
    setNotice("");
    // 发送时自动滑出右侧全高抽屉，方便立即阅读 AI 回复并与左侧设定对照
    setDrawerOpen(true);

    const history = messages.map((m) => ({ role: m.role, content: m.content }));
    const displayUserMsg = attachment
      ? `📄 [${attachment.filename} · ${attachment.content.length.toLocaleString()} 字]${text ? `\n${text}` : ""}`
      : text;

    const currentAttachment = attachment;
    setMessages([...messages, { role: "user", content: displayUserMsg }]);
    setInput("");
    setAttachment(null);

    try {
      const payload: Record<string, unknown> = {
        action: "chat",
        message: text,
        history,
      };
      if (currentAttachment) {
        payload.attachment = {
          filename: currentAttachment.filename,
          content: currentAttachment.content,
        };
      }
      const data = await post(payload);
      const bible = data.bible as Bible;
      setForm(bible);
      setMissing((data.missing as string[]) ?? []);
      setReady(Boolean(data.readyToConfirm));
      if (Array.isArray(data.chatHistory)) {
        setMessages(data.chatHistory as Msg[]);
      } else {
        setMessages((prev) => [...prev, { role: "assistant", content: String(data.reply) }]);
      }
      setActiveTab("bible");
      await load();
    } catch (e) {
      setNotice(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(false);
    }
  };

  const clearChat = async () => {
    if (busy || messages.length === 0) return;
    setBusy(true);
    try {
      await post({ action: "clear-chat" });
      setMessages([]);
      setMissing([]);
      setNotice("访谈对话记录已清空（Story Bible 草案不受影响）");
    } catch (e) {
      setNotice(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(false);
    }
  };

  const save = async () => {
    setBusy(true);
    try {
      await post({ action: "save", bible: form });
      await load();
      setNotice("草案已保存");
    } catch (e) {
      setNotice(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(false);
    }
  };

  const confirm = async () => {
    setBusy(true);
    try {
      await post({ action: "save", bible: form });
      await post({ action: "confirm-bible" });
      await load();
      setNotice("Story Bible 已确认，角色已建档");
    } catch (e) {
      setNotice(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(false);
    }
  };

  const genVolumes = async () => {
    setBusy(true);
    try {
      await post({ action: "generate-volumes" });
      await load();
      setActiveTab("volumes");
      setNotice("卷纲已生成");
    } catch (e) {
      setNotice(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(false);
    }
  };

  const confirmVolumes = async () => {
    setBusy(true);
    try {
      await post({ action: "confirm-volumes" });
      await load();
      setNotice("卷纲已确认");
    } catch (e) {
      setNotice(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(false);
    }
  };

  const status = snap?.status;
  const bibleConfirmed = status?.bible === "confirmed";

  return (
    <main className="app">
      <div className="sticky-header">
        <header className="topbar">
          <h1>
            <BrandLogo suffix={t("bible.title")} href="/" />
          </h1>
          <span className="sub">{t("bible.subtitle")}</span>
          <span className="spacer" />
          {status && (
            <span className={"badge " + (bibleConfirmed ? "ok" : "warn")}>
              Bible: {status.bible}
            </span>
          )}
          {status && (
            <span className={"badge " + (status.volumes === "confirmed" ? "ok" : "")}>
              Volumes: {status.volumes}
            </span>
          )}
          <button
            type="button"
            className={"btn " + (drawerOpen ? "primary" : "")}
            onClick={() => setDrawerOpen((v) => !v)}
          >
            {drawerOpen
              ? t("bible.chatCollapse")
              : t("bible.chatExpand", { n: messages.length })}
          </button>
          <a className="btn" href="/cards">
            {t("nav.cards")}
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
          <span>{t("bible.title")}</span>
          <span>/</span>
          <span className="crumb-active">
            {activeTab === "bible" ? t("bible.tabBible") : t("bible.tabVolumes")}
          </span>
          {missing.length > 0 && (
            <span className="badge warn" style={{ marginLeft: 8 }}>
              {t("bible.missingPrefix")}: {missing.join("、")}
            </span>
          )}
          <span className="spacer" />
          {notice && <span className="badge ok">{notice}</span>}
        </nav>
      </div>

      {/* 隐藏文件选择器（供底栏与抽屉共用） */}
      <input
        ref={fileInputRef}
        type="file"
        accept=".txt,.md,.markdown,text/plain,text/markdown"
        style={{ display: "none" }}
        onChange={(e) => void handleOutlineFile(e.target.files?.[0])}
      />

      <div className="bible-shell">
        {/* ── 主体区（100% 无遮挡空间）：Story Bible & 卷级骨架 双 Tab ── */}
        <section className="card" style={{ flex: 1 }}>
          <div className="row" style={{ justifyContent: "space-between", marginBottom: 14 }}>
            <div className="tabs" style={{ marginBottom: 0 }}>
              <button
                type="button"
                className={`tab ${activeTab === "bible" ? "active" : ""}`}
                onClick={() => setActiveTab("bible")}
              >
                {t("bible.tabBible")}
                {ready && (
                  <span className="badge ok" style={{ marginLeft: 8 }}>
                    {t("bible.readyBadge")}
                  </span>
                )}
              </button>
              <button
                type="button"
                className={`tab ${activeTab === "volumes" ? "active" : ""}`}
                onClick={() => setActiveTab("volumes")}
              >
                {t("bible.tabVolumes")}
                {snap?.volumes && (
                  <span className="badge" style={{ marginLeft: 8 }}>
                    {snap.volumes.arcs.length} 卷 / {snap.volumes.totalChapters} 章
                  </span>
                )}
              </button>
            </div>

            {activeTab === "bible" ? (
              <div className="row">
                <button className="btn" type="button" onClick={() => void save()} disabled={busy}>
                  {t("bible.saveDraft")}
                </button>
                <button
                  className="btn primary"
                  type="button"
                  onClick={() => void confirm()}
                  disabled={busy || bibleConfirmed}
                >
                  {bibleConfirmed ? t("bible.confirmed") : t("bible.confirmBible")}
                </button>
              </div>
            ) : (
              <div className="row">
                <button
                  className="btn"
                  type="button"
                  onClick={() => void genVolumes()}
                  disabled={busy || !bibleConfirmed}
                >
                  {snap?.volumes ? t("bible.regenVolumes") : t("bible.genVolumes")}
                </button>
                <button
                  className="btn primary"
                  type="button"
                  onClick={() => void confirmVolumes()}
                  disabled={busy || !snap?.volumes || status?.volumes === "confirmed"}
                >
                  {status?.volumes === "confirmed" ? t("bible.confirmed") : t("bible.confirmVolumes")}
                </button>
              </div>
            )}
          </div>

          {activeTab === "bible" && (
            <div className="bible-form-grid">
              <div>
                <div className="field-grid">
                  <div className="field">
                    <label>{t("project.fieldTitle")}</label>
                    <input
                      value={form.title}
                      onChange={(e) => setForm({ ...form, title: e.target.value })}
                    />
                  </div>
                  <div className="field">
                    <label>{t("project.fieldGenre")}</label>
                    <input
                      value={form.genre}
                      onChange={(e) => setForm({ ...form, genre: e.target.value })}
                    />
                  </div>
                </div>

                <div className="field">
                  <label>{t("project.fieldPremise")}</label>
                  <AutoTextarea
                    minHeight={130}
                    maxHeight={360}
                    value={form.premise}
                    onChange={(e) => setForm({ ...form, premise: e.target.value })}
                  />
                </div>

                <div className="field-grid">
                  <div className="field">
                    <label>作者想表达的理念 / Theme</label>
                    <AutoTextarea
                      minHeight={84}
                      maxHeight={240}
                      value={form.theme}
                      onChange={(e) => setForm({ ...form, theme: e.target.value })}
                    />
                  </div>
                  <div className="field">
                    <label>预期阅读体验 / Reading Experience</label>
                    <AutoTextarea
                      minHeight={84}
                      maxHeight={240}
                      value={form.readingExperience}
                      onChange={(e) => setForm({ ...form, readingExperience: e.target.value })}
                    />
                  </div>
                </div>

                <div className="field" style={{ marginBottom: 0 }}>
                  <label>早期高光锚点 / Highlights（每行一条）</label>
                  <AutoTextarea
                    className="mono"
                    minHeight={84}
                    maxHeight={240}
                    value={form.highlights.join("\n")}
                    onChange={(e) =>
                      setForm({
                        ...form,
                        highlights: e.target.value
                          .split("\n")
                          .map((s) => s.trim())
                          .filter(Boolean),
                      })
                    }
                  />
                </div>
              </div>

              <div>
                <div className="world-title">
                  主要角色（{form.mainCharacters.length} · 由访谈或上传提纲自动提炼）
                </div>
                {form.mainCharacters.length === 0 ? (
                  <p className="hint">
                    暂无主要角色。可在底部快捷栏输入想法或上传 `.txt` / `.md` 提纲文件自动抽取。
                  </p>
                ) : (
                  <div style={{ display: "flex", flexDirection: "column", gap: 10 }}>
                    {form.mainCharacters.map((c, i) => (
                      <div key={i} className="bible-arc-card">
                        <div className="world-head">
                          <strong>{c.name}</strong>
                          <span className="badge">{c.role}</span>
                        </div>
                        {c.goal && <div className="world-text">目标：{c.goal}</div>}
                        {c.knows.length > 0 && (
                          <div className="hint" style={{ marginTop: 4 }}>
                            已知：{c.knows.join("；")}
                          </div>
                        )}
                        {c.doesntKnow.length > 0 && (
                          <div className="hint" style={{ marginTop: 2 }}>
                            不知道：{c.doesntKnow.join("；")}
                          </div>
                        )}
                        {c.constraints.length > 0 && (
                          <div className="hint" style={{ marginTop: 2 }}>
                            约束：{c.constraints.join("；")}
                          </div>
                        )}
                      </div>
                    ))}
                  </div>
                )}
                <p className="hint" style={{ marginTop: 12 }}>
                  确认后：Bible 字段写入作品设定，主要角色写入人物档案（按名字增量填空，不覆盖已有记忆）。
                </p>
              </div>
            </div>
          )}

          {activeTab === "volumes" && (
            <div>
              {!bibleConfirmed && (
                <p className="hint" style={{ marginTop: 0, color: "var(--warn)" }}>
                  {t("bible.needBibleFirst")}
                </p>
              )}

              {snap?.volumes ? (
                <>
                  <p className="hint" style={{ marginTop: 0, marginBottom: 14 }}>
                    总章数 {snap.volumes.totalChapters} · {snap.volumes.arcs.length} 卷
                    {snap.volumes.notes ? ` · ${snap.volumes.notes}` : ""}
                  </p>
                  <div className="bible-volumes-grid">
                    {snap.volumes.arcs.map((a, i) => (
                      <div key={i} className="bible-arc-card">
                        <div className="world-head">
                          <strong>
                            Vol.{i + 1} · {a.title}
                          </strong>
                          <span className="spacer" />
                          <span className="badge">{a.estimatedChapters} 章</span>
                        </div>
                        <div className="world-text" style={{ marginBottom: 8 }}>
                          {a.goal}
                        </div>
                        {a.keyEvents.map((ev, j) => (
                          <div key={j} className="world-kv" style={{ gridTemplateColumns: "24px minmax(0, 1fr)" }}>
                            <span className="muted">{j + 1}.</span>
                            <span>{ev}</span>
                          </div>
                        ))}
                        {a.opensThreads.length > 0 && (
                          <div className="hint" style={{ marginTop: 8 }}>
                            新开线索：{a.opensThreads.join("、")}
                          </div>
                        )}
                      </div>
                    ))}
                  </div>
                </>
              ) : (
                <p className="hint">（还没有卷纲：确认 Story Bible 后点击右上角「生成卷纲」）</p>
              )}
            </div>
          )}
        </section>

        {/* ── 底部极薄快捷指令栏（不渲染对话历史，零纵向挤压） ── */}
        {!drawerOpen && (
          <div className="bible-quickbar-wrap">
            {attachment && (
              <div className="row">
                <span className="attachment-chip">
                  <span>
                    📄 {attachment.filename} ({attachment.content.length.toLocaleString()} chars
                    {attachment.truncated ? ", truncated" : ""})
                  </span>
                  <button
                    type="button"
                    className="btn mini"
                    style={{ border: "none", padding: "0 4px" }}
                    onClick={() => setAttachment(null)}
                    aria-label="Remove attachment"
                  >
                    ×
                  </button>
                </span>
              </div>
            )}

            <div className="bible-quickbar">
              <button
                type="button"
                className="btn"
                disabled={busy}
                onClick={() => fileInputRef.current?.click()}
                title={t("bible.uploadOutline")}
              >
                📎
              </button>
              <input
                placeholder={t("bible.quickPlaceholder")}
                value={input}
                onChange={(e) => setInput(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === "Enter" && !e.shiftKey) {
                    e.preventDefault();
                    void send();
                  }
                }}
                disabled={busy}
              />
              <button
                type="button"
                className="btn"
                onClick={() => setDrawerOpen(true)}
              >
                {t("bible.chatExpand", { n: messages.length })}
              </button>
              <button
                className="btn primary"
                type="button"
                onClick={() => void send()}
                disabled={busy || (!input.trim() && !attachment)}
              >
                {busy ? t("bible.sending") : t("bible.send")}
              </button>
            </div>
          </div>
        )}
      </div>

      {/* ── 右侧全高滑出式 Copilot 访谈抽屉 ───────────────────────── */}
      {drawerOpen && (
        <div
          className="copilot-backdrop"
          onClick={() => setDrawerOpen(false)}
          aria-hidden="true"
        />
      )}
      <aside
        className={"copilot-drawer " + (drawerOpen ? "open" : "")}
        aria-label={t("bible.chatHeader")}
      >
        <div className="copilot-drawer-head">
          <div className="row" style={{ justifyContent: "space-between" }}>
            <div className="row" style={{ gap: 8 }}>
              <strong>{t("bible.chatHeader")}</strong>
              <span className="badge">{messages.length}</span>
              {ready && <span className="badge ok">{t("bible.readyBadge")}</span>}
            </div>
            <div className="row" style={{ gap: 6 }}>
              {messages.length > 0 && (
                <button
                  type="button"
                  className="btn mini"
                  disabled={busy}
                  onClick={() => void clearChat()}
                >
                  {t("bible.clearChat")}
                </button>
              )}
              <button
                type="button"
                className="btn mini"
                onClick={() => setDrawerOpen(false)}
              >
                {t("bible.closeDrawer")} (Esc)
              </button>
            </div>
          </div>
          {missing.length > 0 && (
            <div className="row">
              <span className="badge warn">
                {t("bible.missingPrefix")}: {missing.join("、")}
              </span>
            </div>
          )}
        </div>

        <div ref={chatRef} className="copilot-drawer-body">
          {messages.length === 0 && (
            <span className="hint">{t("bible.chatEmpty")}</span>
          )}
          {messages.map((m, i) => (
            <div
              key={i}
              className={"copilot-bubble " + (m.role === "user" ? "user" : "assistant")}
            >
              {m.content}
            </div>
          ))}
        </div>

        <div className="copilot-drawer-foot">
          {attachment && (
            <div className="row">
              <span className="attachment-chip">
                <span>
                  📄 {attachment.filename} ({attachment.content.length.toLocaleString()} chars
                  {attachment.truncated ? ", truncated" : ""})
                </span>
                <button
                  type="button"
                  className="btn mini"
                  style={{ border: "none", padding: "0 4px" }}
                  onClick={() => setAttachment(null)}
                  aria-label="Remove attachment"
                >
                  ×
                </button>
              </span>
            </div>
          )}

          <div className="bible-composer">
            <AutoTextarea
              minHeight={56}
              maxHeight={180}
              placeholder={t("bible.chatPlaceholder")}
              value={input}
              onChange={(e) => setInput(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === "Enter" && !e.shiftKey) {
                  e.preventDefault();
                  void send();
                }
              }}
              disabled={busy}
            />
            <div className="row" style={{ justifyContent: "space-between" }}>
              <button
                type="button"
                className="btn mini"
                disabled={busy}
                onClick={() => fileInputRef.current?.click()}
              >
                {t("bible.uploadOutline")}
              </button>
              <button
                className="btn primary"
                type="button"
                onClick={() => void send()}
                disabled={busy || (!input.trim() && !attachment)}
              >
                {busy ? t("bible.sending") : t("bible.send")}
              </button>
            </div>
          </div>
        </div>
      </aside>
    </main>
  );
}
