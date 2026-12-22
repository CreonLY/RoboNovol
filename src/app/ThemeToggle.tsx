"use client";

import { useEffect, useState } from "react";
import { useI18n } from "@/lib/i18n";

type Theme = "dark" | "light";

export function ThemeToggle() {
  const { t } = useI18n();
  const [theme, setTheme] = useState<Theme>("dark");

  useEffect(() => {
    const saved = document.documentElement.dataset.theme;
    if (saved === "light" || saved === "dark") {
      setTheme(saved);
    }
  }, []);

  const toggle = () => {
    const next: Theme = theme === "dark" ? "light" : "dark";
    setTheme(next);
    document.documentElement.dataset.theme = next;
    try {
      localStorage.setItem("nh-theme", next);
    } catch {
      // ignore
    }
  };

  return (
    <button
      className="btn"
      type="button"
      onClick={toggle}
      title={theme === "dark" ? t("theme.toLightTitle") : t("theme.toDarkTitle")}
    >
      {theme === "dark" ? t("theme.toLight") : t("theme.toDark")}
    </button>
  );
}
