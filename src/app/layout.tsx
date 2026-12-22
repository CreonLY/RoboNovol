import type { Metadata } from "next";
import "./globals.css";
import { I18nProvider } from "@/lib/i18n";

export const metadata: Metadata = {
  title: "RoboNovol · AI 长篇写作工坊",
  description: "分层上下文 + 故事状态机 + 契约校验的长篇小说创作 Agent",
};

const THEME_INIT_SCRIPT = `(function(){try{var t=localStorage.getItem('nh-theme');if(t==='light'||t==='dark'){document.documentElement.dataset.theme=t;}var l=localStorage.getItem('nh-lang');if(l==='en'||l==='zh'){document.documentElement.lang=l==='en'?'en':'zh-CN';}}catch(e){}})();`;

export default function RootLayout({ children }: { children: React.ReactNode }) {
  return (
    <html lang="zh-CN" suppressHydrationWarning>
      <head>
        <script dangerouslySetInnerHTML={{ __html: THEME_INIT_SCRIPT }} />
      </head>
      <body>
        <I18nProvider>{children}</I18nProvider>
      </body>
    </html>
  );
}
