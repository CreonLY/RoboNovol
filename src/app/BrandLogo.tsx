"use client";

type BrandLogoProps = {
  /** 可选后缀，如 "卡片工坊"；主工作台留空 */
  suffix?: string;
  /** 作为首页返回链接（子页面用） */
  href?: string;
};

/**
 * RoboNovol 矢量徽标：
 *   左半边「robo」= 实底面罩中的机械双眸（朝右凝望）
 *   右半边「novol」= 镜框同色 o-v-o 圆框鼻眼镜（朝左回望）
 *   两者目光交汇，随日间/夜间主题自动切换高对比配色。
 */
export function BrandLogo({ suffix, href }: BrandLogoProps) {
  const content = (
    <span className="brand-logo">
      <svg
        width="46"
        height="24"
        viewBox="0 0 46 24"
        fill="none"
        xmlns="http://www.w3.org/2000/svg"
        aria-hidden="true"
      >
        {/* 左：robo 实底机器人面部（双眸 + 高光向右凝望） */}
        <rect
          x="1"
          y="4.2"
          width="19"
          height="13.6"
          rx="6.8"
          fill="var(--accent)"
        />
        <circle cx="7.2" cy="11" r="3.1" fill="var(--panel)" />
        <circle cx="14.2" cy="11" r="3.1" fill="var(--panel)" />
        <circle cx="8.3" cy="11" r="1.5" fill="var(--text)" />
        <circle cx="15.3" cy="11" r="1.5" fill="var(--text)" />
        <circle cx="9.0" cy="10.4" r="0.55" fill="var(--panel)" />
        <circle cx="16.0" cy="10.4" r="0.55" fill="var(--panel)" />

        {/* 右：novol 圆框鼻眼镜（镜框与 V 字鼻梁同为墨/浅主色，向左回望） */}
        <circle
          cx="29.5"
          cy="11.2"
          r="4.5"
          stroke="var(--text)"
          strokeWidth="1.7"
          fill="var(--panel)"
        />
        <circle
          cx="39.9"
          cy="11.2"
          r="4.5"
          stroke="var(--text)"
          strokeWidth="1.7"
          fill="var(--panel)"
        />
        <path
          d="M33.6 10.2 L34.7 12.6 L35.8 10.2"
          stroke="var(--text)"
          strokeWidth="1.7"
          strokeLinecap="round"
          strokeLinejoin="round"
        />
        <circle cx="28.1" cy="11.2" r="1.5" fill="var(--text)" />
        <circle cx="38.5" cy="11.2" r="1.5" fill="var(--text)" />
        <circle cx="27.5" cy="10.6" r="0.55" fill="var(--panel)" />
        <circle cx="37.9" cy="10.6" r="0.55" fill="var(--panel)" />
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
