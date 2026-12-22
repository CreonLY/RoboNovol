"use client";

import { useEffect, useState } from "react";
import { useI18n } from "@/lib/i18n";

type Theme = "dark" | "light";

function syncFavicon(theme: Theme): void {
  if (typeof document === "undefined") return;
  const href = theme === "light" ? "/favicon-light.svg" : "/favicon-dark.svg";
  let link = document.getElementById("nh-favicon") as HTMLLinkElement | null;
  if (!link) {
    link = document.querySelector('link[rel~="icon"]') as HTMLLinkElement | null;
  }
  if (!link) {
    link = document.createElement("link");
    link.id = "nh-favicon";
    link.rel = "icon";
    link.type = "image/svg+xml";
    document.head.appendChild(link);
  }
  if (link.getAttribute("href") !== href) {
    link.setAttribute("href", href);
  }
}

export function ThemeToggle() {
  const { t } = useI18n();
  const [theme, setTheme] = useState<Theme>("dark");

  useEffect(() => {
    const saved = document.documentElement.dataset.theme;
    if (saved === "light" || saved === "dark") {
      setTheme(saved);
      syncFavicon(saved);
    }
  }, []);

  const toggle = () => {
    const next: Theme = theme === "dark" ? "light" : "dark";
    setTheme(next);
    document.documentElement.dataset.theme = next;
    syncFavicon(next);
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
