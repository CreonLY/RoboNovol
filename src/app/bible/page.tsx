"use client";

import { useCallback, useEffect, useRef, useState } from "react";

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

type Snapshot = {
  status: { bible: string; volumes: string };
  bible: Bible;
  volumes: Volumes | null;
};

type Msg = { role: "user" | "assistant"; content: string };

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
  const [snap, setSnap] = useState<Snapshot | null>(null);
  const [form, setForm] = useState<Bible>(EMPTY);
  const [messages, setMessages] = useState<Msg[]>([]);
  const [input, setInput] = useState("");
  const [missing, setMissing] = useState<string[]>([]);
  const [ready, setReady] = useState(false);
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState("");
  const chatRef = useRef<HTMLDivElement>(null);

  const load = useCallback(async () => {
    const res = await fetch("/api/bible");
    if (!res.ok) return;
    const data = (await res.json()) as Snapshot;
    setSnap(data);
    setForm(data.bible);
  }, []);

  useEffect(() => {
    void load();
  }, [load]);

  useEffect(() => {
    const el = chatRef.current;
    if (el) el.scrollTop = el.scrollHeight;
  }, [messages]);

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

  const send = async () => {
    const text = input.trim();
    if (!text || busy) return;
    setBusy(true);
    setNotice("");
    const history = messages;
    setMessages([...history, { role: "user", content: text }]);
    setInput("");
    try {
      const data = await post({ action: "chat", message: text, history });
      const bible = data.bible as Bible;
      setForm(bible);
      setMissing((data.missing as string[]) ?? []);
      setReady(Boolean(data.readyToConfirm));
      setMessages((prev) => [...prev, { role: "assistant", content: String(data.reply) }]);
      await load();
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
      <header className="topbar">
        <h1>故事设定</h1>
        <span className="sub">阶段 1 · 访谈 → Story Bible ｜ 阶段 2 · 卷纲</span>
        <span className="spacer" />
        {status && (
          <span className={"badge " + (bibleConfirmed ? "ok" : "warn")}>
            Bible: {status.bible}
          </span>
        )}
        <a className="btn" href="/">
          返回工作台
        </a>
      </header>

      {notice && <p className="hint" style={{ marginBottom: 12 }}>{notice}</p>}

      <div className="grid">
        {/* 访谈 */}
        <section className="card">
          <h2>
            访谈
            {missing.length > 0 && <span className="badge warn">还差 {missing.join("、")}</span>}
          </h2>

          <div
            ref={chatRef}
            style={{
              maxHeight: 360,
              overflow: "auto",
              display: "flex",
              flexDirection: "column",
              gap: 8,
              marginBottom: 10,
              minHeight: 120,
            }}
          >
            {messages.length === 0 && (
              <span className="hint">
                从一句"我想写一本……"开始。AI 会逐项问清题材、阅读体验、理念、高光画面和角色。
              </span>
            )}
            {messages.map((m, i) => (
              <div
                key={i}
                style={{
                  alignSelf: m.role === "user" ? "flex-end" : "flex-start",
                  background: m.role === "user" ? "rgba(79,156,249,0.14)" : "var(--panel-2)",
                  border: "1px solid var(--border)",
                  borderRadius: 8,
                  padding: "8px 10px",
                  maxWidth: "92%",
                  whiteSpace: "pre-wrap",
                  fontSize: 13,
                }}
              >
                {m.content}
              </div>
            ))}
          </div>

          <div className="row">
            <input
              className="grow"
              placeholder="说说你想写的书…"
              value={input}
              onChange={(e) => setInput(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === "Enter" && !e.shiftKey) void send();
              }}
              disabled={busy}
            />
            <button className="btn primary" type="button" onClick={() => void send()} disabled={busy}>
              {busy ? "…" : "发送"}
            </button>
          </div>
        </section>

        {/* Bible 草案 */}
        <section className="card">
          <h2>
            Story Bible 草案
            {ready && <span className="badge ok">可以确认了</span>}
          </h2>

          <div className="field">
            <label>标题</label>
            <input value={form.title} onChange={(e) => setForm({ ...form, title: e.target.value })} />
          </div>
          <div className="field">
            <label>题材</label>
            <input value={form.genre} onChange={(e) => setForm({ ...form, genre: e.target.value })} />
          </div>
          <div className="field">
            <label>核心设定</label>
            <textarea
              value={form.premise}
              onChange={(e) => setForm({ ...form, premise: e.target.value })}
            />
          </div>
          <div className="field">
            <label>作者想表达的理念</label>
            <textarea
              style={{ minHeight: 60 }}
              value={form.theme}
              onChange={(e) => setForm({ ...form, theme: e.target.value })}
            />
          </div>
          <div className="field">
            <label>预期阅读体验</label>
            <textarea
              style={{ minHeight: 60 }}
              value={form.readingExperience}
              onChange={(e) => setForm({ ...form, readingExperience: e.target.value })}
            />
          </div>
          <div className="field">
            <label>早期高光锚点（每行一个）</label>
            <textarea
              className="mono"
              style={{ minHeight: 60 }}
              value={form.highlights.join("\n")}
              onChange={(e) =>
                setForm({
                  ...form,
                  highlights: e.target.value.split("\n").map((s) => s.trim()).filter(Boolean),
                })
              }
            />
          </div>

          <div className="field">
            <label>主要角色（由访谈生成）</label>
            {form.mainCharacters.length === 0 && <span className="hint">（还没有）</span>}
            {form.mainCharacters.map((c, i) => (
              <div key={i} className="world-item">
                <div className="world-head">
                  <strong>{c.name}</strong>
                  <span className="muted" style={{ fontSize: 11 }}>{c.role}</span>
                </div>
                {c.goal && <div className="hint">目标：{c.goal}</div>}
                {c.knows.length > 0 && <div className="hint">已知：{c.knows.join("；")}</div>}
                {c.doesntKnow.length > 0 && (
                  <div className="hint">不知道：{c.doesntKnow.join("；")}</div>
                )}
                {c.constraints.length > 0 && (
                  <div className="hint">约束：{c.constraints.join("；")}</div>
                )}
              </div>
            ))}
          </div>

          <div className="row">
            <button className="btn" type="button" onClick={() => void save()} disabled={busy}>
              保存草案
            </button>
            <button
              className="btn primary"
              type="button"
              onClick={() => void confirm()}
              disabled={busy || bibleConfirmed}
            >
              {bibleConfirmed ? "已确认" : "确认并建档"}
            </button>
          </div>
          <p className="hint" style={{ marginTop: 8 }}>
            确认后：Bible 字段写入作品设定，主要角色写入人物档案（按名字更新，不删除已有角色）。
          </p>
        </section>
      </div>

      {/* 卷纲 */}
      <section className="card" style={{ marginTop: 16 }}>
        <h2>
          卷级骨架（阶段 2）
          {status && <span className="badge">{status.volumes}</span>}
        </h2>

        <div className="row" style={{ marginBottom: 12 }}>
          <button
            className="btn"
            type="button"
            onClick={() => void genVolumes()}
            disabled={busy || !bibleConfirmed}
          >
            {snap?.volumes ? "重新生成卷纲" : "生成卷纲"}
          </button>
          <button
            className="btn primary"
            type="button"
            onClick={() => void confirmVolumes()}
            disabled={busy || !snap?.volumes || status?.volumes === "confirmed"}
          >
            {status?.volumes === "confirmed" ? "已确认" : "确认卷纲"}
          </button>
          {!bibleConfirmed && <span className="hint">先确认 Story Bible 才能生成卷纲</span>}
        </div>

        {snap?.volumes ? (
          <>
            <p className="hint">
              总章数 {snap.volumes.totalChapters} · {snap.volumes.arcs.length} 卷
              {snap.volumes.notes ? ` · ${snap.volumes.notes}` : ""}
            </p>
            <div className="world-grid">
              {snap.volumes.arcs.map((a, i) => (
                <div key={i} className="world-item">
                  <div className="world-head">
                    <strong>{a.title}</strong>
                    <span className="muted" style={{ fontSize: 11 }}>{a.estimatedChapters} 章</span>
                  </div>
                  <div className="hint" style={{ marginBottom: 4 }}>{a.goal}</div>
                  {a.keyEvents.map((e, j) => (
                    <div key={j} className="world-kv">
                      <span className="muted">{j + 1}</span>
                      <span>{e}</span>
                    </div>
                  ))}
                  {a.opensThreads.length > 0 && (
                    <div className="hint" style={{ marginTop: 4 }}>
                      新线：{a.opensThreads.join("、")}
                    </div>
                  )}
                </div>
              ))}
            </div>
          </>
        ) : (
          <span className="hint">（还没有卷纲）</span>
        )}
      </section>
    </main>
  );
}
