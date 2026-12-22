"use client";

import { useEffect, useState } from "react";
import type { ModelConfigPatch, RoleName, RoleOverride } from "@/lib/config";
import { useI18n } from "@/lib/i18n";
import { ThemeToggle } from "../ThemeToggle";
import { BrandLogo } from "../BrandLogo";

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

type SettingsCategory = "gateway" | "roles" | "preferences";

const ALL_ROLES: Array<{ name: RoleName; zh: string; en: string }> = [
  { name: "outline", zh: "章纲规划", en: "Outline" },
  { name: "draft", zh: "正文生成", en: "Draft" },
  { name: "expand", zh: "字数扩写", en: "Expand" },
  { name: "critic", zh: "专职审阅", en: "Critic" },
  { name: "revise", zh: "定向重写", en: "Revise" },
  { name: "polish", zh: "去 AI 味润色（推荐异构模型）", en: "De-Slop Polish (heterogeneous)" },
  { name: "extract", zh: "章末抽取", en: "Extract" },
  { name: "bible", zh: "故事访谈", en: "Story Bible" },
  { name: "volumes", zh: "卷纲规划", en: "Volumes" },
  { name: "style", zh: "风格/结构编译", en: "Card Compiler" },
];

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
  if (key) patch.apiKey = key;
  return patch;
}

export default function SettingsPage() {
  const { locale, availableLanguages, setLocale, t } = useI18n();
  const [category, setCategory] = useState<SettingsCategory>("gateway");
  const [cfg, setCfg] = useState<PublicCfg>(DEFAULT_CFG);
  const [presets, setPresets] = useState<Preset[]>([]);
  const [apiKey, setApiKey] = useState("");
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState("");

  useEffect(() => {
    void (async () => {
      try {
        const res = await fetch("/api/settings");
        if (!res.ok) return;
        const data = await res.json();
        setCfg({ ...DEFAULT_CFG, ...data.config });
        setPresets(data.presets ?? []);
      } catch (e) {
        setNotice(e instanceof Error ? e.message : String(e));
      }
    })();
  }, []);

  const saveCfg = async () => {
    setBusy(true);
    setNotice("");
    try {
      const res = await fetch("/api/settings", {
        method: "PUT",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(toModelConfigPatch(cfg, apiKey)),
      });
      const data = await res.json();
      if (!res.ok) {
        setNotice(`${data.error}: ${(data.issues ?? []).join("; ")}`);
        return;
      }
      setCfg({ ...DEFAULT_CFG, ...data.config });
      setApiKey("");
      setNotice(t("settings.saved"));
    } finally {
      setBusy(false);
    }
  };

  const applyPreset = (p: Preset) => {
    setCfg((prev) => ({
      ...prev,
      baseUrl: p.baseUrl,
      model: p.model,
      jsonMode: p.jsonMode,
    }));
  };

  const overriddenRoleCount = Object.values(cfg.roles ?? {}).filter(
    (ov) => ov && (ov.model || ov.baseUrl || ov.temperature !== undefined),
  ).length;

  const currentLangLabel =
    availableLanguages.find((l) => l.code === locale)?.label ?? locale;

  const categoryTitle =
    category === "gateway"
      ? t("settings.catGateway")
      : category === "roles"
        ? t("settings.catRoles")
        : t("settings.catPrefs");

  return (
    <main className="app">
      <div className="sticky-header">
        <header className="topbar">
          <h1>
            <BrandLogo suffix={t("settings.title")} href="/" />
          </h1>
          <span className="sub">{t("settings.subtitle")}</span>
          <span className="spacer" />
          <a className="btn" href="/bible">
            {t("nav.bible")}
          </a>
          <a className="btn" href="/cards">
            {t("nav.cards")}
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
          <span>{t("settings.title")}</span>
          <span>/</span>
          <span className="crumb-active">{categoryTitle}</span>
          <span className="spacer" />
          {notice && <span className="badge ok">{notice}</span>}
        </nav>
      </div>

      <div className="settings-grid">
        {/* ── 左列（随屏浮动固定）：父级设置分类列表 ──────────────── */}
        <aside className="col sticky-sidebar">
          <section className="card">
            <h2>{t("settings.navTitle")}</h2>
            <nav className="settings-nav" aria-label={t("settings.navTitle")}>
              <button
                type="button"
                className={"settings-nav-item " + (category === "gateway" ? "active" : "")}
                onClick={() => setCategory("gateway")}
              >
                <span>⚡ {t("settings.catGateway")}</span>
                <span className={"badge " + (cfg.hasApiKey ? "ok" : "warn")}>
                  {cfg.hasApiKey ? "OK" : "!"}
                </span>
              </button>

              <button
                type="button"
                className={"settings-nav-item " + (category === "roles" ? "active" : "")}
                onClick={() => setCategory("roles")}
              >
                <span>🧭 {t("settings.catRoles")}</span>
                <span className="badge">
                  {overriddenRoleCount}/{ALL_ROLES.length}
                </span>
              </button>

              <button
                type="button"
                className={"settings-nav-item " + (category === "preferences" ? "active" : "")}
                onClick={() => setCategory("preferences")}
              >
                <span>🎨 {t("settings.catPrefs")}</span>
                <span className="badge">{currentLangLabel}</span>
              </button>
            </nav>
          </section>
        </aside>

        {/* ── 右列主面板：展示当前选中分类的具体配置项 ────────────── */}
        <div className="col">
          {category === "gateway" && (
            <section className="card">
              <h2>
                {t("settings.gatewayTitle")}
                <span className={"badge " + (cfg.hasApiKey ? "ok" : "warn")}>
                  {cfg.hasApiKey
                    ? t("model.configured", { hint: cfg.apiKeyHint })
                    : t("model.unconfigured")}
                </span>
              </h2>

              {presets.length > 0 && (
                <div className="row" style={{ marginBottom: 14 }}>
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

              <div className="row">
                <div className="field grow">
                  <label>{t("settings.baseUrl")}</label>
                  <input
                    className="mono"
                    value={cfg.baseUrl}
                    onChange={(e) => setCfg({ ...cfg, baseUrl: e.target.value })}
                  />
                </div>
                <div className="field grow">
                  <label>{t("settings.defaultModel")}</label>
                  <input
                    className="mono"
                    value={cfg.model}
                    onChange={(e) => setCfg({ ...cfg, model: e.target.value })}
                  />
                </div>
              </div>

              <div className="field">
                <label>
                  {cfg.hasApiKey ? t("settings.apiKeyKeep") : t("settings.apiKey")}
                </label>
                <input
                  className="mono"
                  type="password"
                  placeholder={cfg.hasApiKey ? t("settings.apiKeyPlaceholder") : "sk-..."}
                  value={apiKey}
                  onChange={(e) => setApiKey(e.target.value)}
                />
              </div>

              <div className="row">
                <div className="field grow">
                  <label>{t("settings.temperature")}</label>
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
                  <label>{t("settings.maxTokens")}</label>
                  <input
                    type="number"
                    min="256"
                    max="65536"
                    value={cfg.maxTokens}
                    onChange={(e) => setCfg({ ...cfg, maxTokens: Number(e.target.value) })}
                  />
                </div>
              </div>

              <div className="row" style={{ marginBottom: 16 }}>
                <label className="hint" style={{ display: "flex", gap: 6, alignItems: "center" }}>
                  <input
                    type="checkbox"
                    style={{ width: "auto" }}
                    checked={cfg.jsonMode}
                    onChange={(e) => setCfg({ ...cfg, jsonMode: e.target.checked })}
                  />
                  {t("settings.jsonMode")}
                </label>
              </div>

              <button
                className="btn primary"
                disabled={busy}
                onClick={() => void saveCfg()}
                type="button"
              >
                {t("settings.saveBtn")}
              </button>
              <p className="hint" style={{ marginTop: 10, marginBottom: 0 }}>
                {t("settings.keyHint")}
              </p>
            </section>
          )}

          {category === "roles" && (
            <section className="card">
              <h2>
                {t("settings.rolesTitle")}
                <span className="badge">
                  {overriddenRoleCount}/{ALL_ROLES.length}
                </span>
              </h2>
              <p className="hint" style={{ marginTop: 0, marginBottom: 14 }}>
                {t("settings.rolesHint")}
              </p>

              <div style={{ display: "flex", flexDirection: "column", gap: 10 }}>
                {ALL_ROLES.map((r) => {
                  const ov = cfg.roles?.[r.name];
                  const updateRole = (patch: Partial<RoleOverride>) => {
                    const next = { ...cfg.roles };
                    const merged: RoleOverride = { ...(next[r.name] ?? {}), ...patch };
                    if (!merged.model) delete merged.model;
                    if (!merged.baseUrl) delete merged.baseUrl;
                    if (merged.temperature === undefined || Number.isNaN(merged.temperature)) {
                      delete merged.temperature;
                    }
                    if (Object.keys(merged).length === 0) {
                      delete next[r.name];
                    } else {
                      next[r.name] = merged;
                    }
                    setCfg({ ...cfg, roles: next });
                  };

                  return (
                    <div
                      key={r.name}
                      style={{
                        border: "1px solid var(--border)",
                        borderRadius: 8,
                        padding: "10px 12px",
                        background: "var(--panel-2)",
                      }}
                    >
                      <div className="row" style={{ justifyContent: "space-between", marginBottom: 6 }}>
                        <strong>
                          <code>{r.name}</code> · {locale === "zh" ? r.zh : r.en}
                        </strong>
                        {ov?.model && <span className="badge ok">{ov.model}</span>}
                      </div>
                      <div className="row" style={{ gap: 8 }}>
                        <input
                          className="mono"
                          style={{ flex: 2 }}
                          placeholder={`model (${cfg.model})`}
                          value={ov?.model ?? ""}
                          onChange={(e) => updateRole({ model: e.target.value.trim() || undefined })}
                        />
                        <input
                          className="mono"
                          style={{ flex: 2 }}
                          placeholder="optional baseUrl"
                          value={ov?.baseUrl ?? ""}
                          onChange={(e) => updateRole({ baseUrl: e.target.value.trim() || undefined })}
                        />
                        <input
                          type="number"
                          step="0.1"
                          min="0"
                          max="2"
                          style={{ width: 96 }}
                          placeholder={`temp ${cfg.temperature}`}
                          value={ov?.temperature ?? ""}
                          onChange={(e) =>
                            updateRole({
                              temperature: e.target.value === "" ? undefined : Number(e.target.value),
                            })
                          }
                        />
                      </div>
                    </div>
                  );
                })}
              </div>

              <div className="row" style={{ justifyContent: "flex-end", marginTop: 16 }}>
                <button
                  className="btn primary"
                  disabled={busy}
                  onClick={() => void saveCfg()}
                  type="button"
                >
                  {t("settings.saveBtn")}
                </button>
              </div>
            </section>
          )}

          {category === "preferences" && (
            <section className="card">
              <h2>{t("settings.prefTitle")}</h2>
              <div
                className="row"
                style={{
                  justifyContent: "space-between",
                  paddingBottom: 14,
                  marginBottom: 14,
                  borderBottom: "1px solid var(--border)",
                }}
              >
                <div>
                  <strong>{t("settings.prefTheme")}</strong>
                </div>
                <ThemeToggle />
              </div>

              <div className="field" style={{ maxWidth: 420, marginBottom: 0 }}>
                <label>{t("settings.prefLang")}</label>
                <select value={locale} onChange={(e) => setLocale(e.target.value)}>
                  {availableLanguages.map((lang) => (
                    <option key={lang.code} value={lang.code}>
                      {lang.label} ({lang.fileName})
                    </option>
                  ))}
                </select>
                <span className="hint">{t("settings.prefLangHint")}</span>
              </div>
            </section>
          )}
        </div>
      </div>
    </main>
  );
}
