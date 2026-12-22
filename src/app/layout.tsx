import type { Metadata } from "next";
import "./globals.css";
import { I18nProvider } from "@/lib/i18n";

export const metadata: Metadata = {
  title: "RoboNovol · AI 长篇写作工坊",
  description: "分层上下文 + 故事状态机 + 契约校验的长篇小说创作 Agent",
};

const THEME_INIT_SCRIPT = `(function(){try{var t=localStorage.getItem('nh-theme');if(t!=='light'&&t!=='dark'){t=(window.matchMedia&&window.matchMedia('(prefers-color-scheme: light)').matches)?'light':'dark';}document.documentElement.dataset.theme=t;var fav=document.getElementById('nh-favicon');if(fav){fav.setAttribute('href',t==='light'?'/favicon-light.svg':'/favicon-dark.svg');}var l=localStorage.getItem('nh-lang');if(l&&l.trim()){document.documentElement.lang=l==='zh'?'zh-CN':l;}}catch(e){}})();`;

export default function RootLayout({ children }: { children: React.ReactNode }) {
  return (
    <html lang="zh-CN" suppressHydrationWarning>
      <head>
        <link id="nh-favicon" rel="icon" type="image/svg+xml" href="/favicon-dark.svg" />
        <script dangerouslySetInnerHTML={{ __html: THEME_INIT_SCRIPT }} />
      </head>
      <body>
        <I18nProvider>{children}</I18nProvider>
      </body>
    </html>
  );
}
