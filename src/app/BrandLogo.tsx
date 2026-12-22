"use client";

type BrandLogoProps = {
  /** 可选后缀，如 "卡片工坊"；主工作台留空 */
  suffix?: string;
  /** 作为首页返回链接（子页面用） */
  href?: string;
};

/**
 * RoboNovol 矢量徽标：
 *   左半边「robo」= 双圆机械光眸（朝右凝望）
 *   右半边「novol」= o-v-o 圆框鼻眼镜（朝左回望）
 *   两者隔空对视，象征人机智识对话与契约共创。
 */
export function BrandLogo({ suffix, href }: BrandLogoProps) {
  const content = (
    <span className="brand-logo">
      <svg
        width="44"
        height="24"
        viewBox="0 0 44 24"
        fill="none"
        xmlns="http://www.w3.org/2000/svg"
        aria-hidden="true"
      >
        {/* 左：robo 机械双眸（朝右望） */}
        <rect
          x="1.2"
          y="4.2"
          width="17.6"
          height="13.6"
          rx="6.8"
          stroke="var(--accent)"
          strokeWidth="1.6"
          fill="rgba(79, 156, 249, 0.1)"
        />
        <circle cx="7.4" cy="11" r="2.1" fill="var(--accent)" />
        <circle cx="13.4" cy="11" r="2.1" fill="var(--accent)" />
        <circle cx="8.1" cy="10.4" r="0.65" fill="var(--panel)" />
        <circle cx="14.1" cy="10.4" r="0.65" fill="var(--panel)" />

        {/* 中间微距对视光点 */}
        <circle cx="22" cy="11" r="1" fill="var(--muted)" opacity="0.6" />

        {/* 右：novol 鼻眼镜 o-v-o（v 为鼻梁架，朝左望） */}
        <circle
          cx="29"
          cy="11.5"
          r="4.3"
          stroke="var(--text)"
          strokeWidth="1.6"
          fill="none"
        />
        <circle
          cx="38.6"
          cy="11.5"
          r="4.3"
          stroke="var(--text)"
          strokeWidth="1.6"
          fill="none"
        />
        {/* 鼻梁架 v 形连弧 */}
        <path
          d="M32.8 10.6 L33.8 12.6 L34.8 10.6"
          stroke="var(--warn)"
          strokeWidth="1.5"
          strokeLinecap="round"
          strokeLinejoin="round"
        />
        {/* 镜片内朝左对视微眸 */}
        <circle cx="28" cy="11.5" r="1.2" fill="var(--text)" opacity="0.85" />
        <circle cx="37.6" cy="11.5" r="1.2" fill="var(--text)" opacity="0.85" />
      </svg>

      <span className="brand-wordmark">
        R<span className="brand-o-robo">o</span>b<span className="brand-o-robo">o</span>
        N<span className="brand-o-novo">o</span>
        <span className="brand-v-bridge">v</span>
        <span className="brand-o-novo">o</span>l
      </span>
      {suffix && <span className="brand-suffix">· {suffix}</span>}
    </span>
  );

  if (href) {
    return (
      <a href={href} className="brand-link" aria-label="RoboNovol">
        {content}
      </a>
    );
  }
  return content;
}
