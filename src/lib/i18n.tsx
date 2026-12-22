"use client";

import { createContext, useCallback, useContext, useEffect, useState } from "react";
import zh from "../../languages/zh.json";
import en from "../../languages/en.json";

export type Locale = string;
export type MessageKey = keyof typeof zh;

export type LanguageOption = {
  code: string;
  label: string;
  fileName: string;
};

const BUILTIN_DICTS: Record<string, Record<string, string>> = {
  zh,
  en,
};

const BUILTIN_OPTIONS: LanguageOption[] = [
  { code: "zh", label: zh["lang.name"] || "简体中文", fileName: "zh.json" },
  { code: "en", label: en["lang.name"] || "English", fileName: "en.json" },
];

type I18nContextValue = {
  locale: Locale;
  availableLanguages: LanguageOption[];
  setLocale: (next: Locale) => void;
  t: (key: MessageKey, vars?: Record<string, string | number>) => string;
};

const I18nContext = createContext<I18nContextValue>({
  locale: "zh",
  availableLanguages: BUILTIN_OPTIONS,
  setLocale: () => {},
  t: (key) => zh[key] ?? key,
});

export function I18nProvider({ children }: { children: React.ReactNode }) {
  const [locale, setLocaleState] = useState<Locale>("zh");
  const [availableLanguages, setAvailableLanguages] = useState<LanguageOption[]>(BUILTIN_OPTIONS);
  const [dicts, setDicts] = useState<Record<string, Record<string, string>>>(BUILTIN_DICTS);

  const loadPack = useCallback(async (code: string) => {
    try {
      const res = await fetch(`/api/languages?code=${encodeURIComponent(code)}`);
      if (!res.ok) return;
      const data = (await res.json()) as { code: string; messages?: Record<string, string> };
      if (data.messages) {
        setDicts((prev) => ({ ...prev, [data.code]: data.messages! }));
      }
    } catch {
      // ignore network error, fallback to builtin
    }
  }, []);

  useEffect(() => {
    let saved = "zh";
    try {
      const raw = localStorage.getItem("nh-lang");
      if (raw && raw.trim()) {
        saved = raw.trim();
        setLocaleState(saved);
        document.documentElement.lang = saved === "zh" ? "zh-CN" : saved;
      }
    } catch {
      // ignore
    }

    // 动态读取项目 languages/ 目录下的全部语言包
    void (async () => {
      try {
        const res = await fetch("/api/languages");
        if (!res.ok) return;
        const data = (await res.json()) as { languages?: LanguageOption[] };
        if (Array.isArray(data.languages) && data.languages.length > 0) {
          setAvailableLanguages(data.languages);
          // 如果用户上次选的是非内置语言包（如 ja.json），立即拉取字典
          if (!(saved in BUILTIN_DICTS) && data.languages.some((l) => l.code === saved)) {
            await loadPack(saved);
          }
        }
      } catch {
        // ignore
      }
    })();
  }, [loadPack]);

  const setLocale = useCallback(
    (next: Locale) => {
      const code = next.trim() || "zh";
      setLocaleState(code);
      document.documentElement.lang = code === "zh" ? "zh-CN" : code;
      try {
        localStorage.setItem("nh-lang", code);
      } catch {
        // ignore
      }
      // 始终尝试刷新对应语言包（允许用户热修改 languages/*.json 或新增语言包）
      void loadPack(code);
    },
    [loadPack],
  );

  const t = useCallback(
    (key: MessageKey, vars?: Record<string, string | number>): string => {
      const dict = dicts[locale] ?? dicts.zh ?? zh;
      let text = dict[key] ?? zh[key] ?? key;
      if (vars) {
        for (const [k, v] of Object.entries(vars)) {
          text = text.replaceAll(`{${k}}`, String(v));
        }
      }
      return text;
    },
    [dicts, locale],
  );

  return (
    <I18nContext.Provider value={{ locale, availableLanguages, setLocale, t }}>
      {children}
    </I18nContext.Provider>
  );
}

export function useI18n() {
  return useContext(I18nContext);
}
