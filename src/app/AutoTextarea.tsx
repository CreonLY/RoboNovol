"use client";

import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useRef,
  type TextareaHTMLAttributes,
} from "react";

type AutoTextareaProps = TextareaHTMLAttributes<HTMLTextAreaElement> & {
  minHeight?: number;
  maxHeight?: number;
};

/**
 * 内容驱动自适应高度的多行输入框：
 * 去掉浏览器原生廉价的斜杠拖拽柄，按文字行数平滑伸缩并在 maxHeight 后切入内部细滚动条。
 */
export function AutoTextarea({
  minHeight = 76,
  maxHeight = 320,
  style,
  value,
  onChange,
  ...rest
}: AutoTextareaProps) {
  const ref = useRef<HTMLTextAreaElement | null>(null);
  const lastWidthRef = useRef<number>(0);

  const syncHeight = useCallback(() => {
    const el = ref.current;
    if (!el) return;
    el.style.height = "auto";
    const measured = el.scrollHeight;
    const clamped = Math.max(minHeight, Math.min(measured, maxHeight));
    el.style.height = `${clamped}px`;
    el.style.overflowY = measured > maxHeight ? "auto" : "hidden";
  }, [minHeight, maxHeight]);

  useLayoutEffect(() => {
    syncHeight();
  }, [value, syncHeight]);

  useEffect(() => {
    const el = ref.current;
    if (!el || typeof ResizeObserver === "undefined") return;
    lastWidthRef.current = el.clientWidth;
    const ro = new ResizeObserver((entries) => {
      const nextWidth = Math.round(entries[0]?.contentRect.width ?? el.clientWidth);
      if (nextWidth !== lastWidthRef.current) {
        lastWidthRef.current = nextWidth;
        syncHeight();
      }
    });
    ro.observe(el);
    return () => ro.disconnect();
  }, [syncHeight]);

  return (
    <textarea
      ref={ref}
      value={value}
      onChange={(e) => {
        onChange?.(e);
        syncHeight();
      }}
      style={{
        minHeight,
        resize: "none",
        ...style,
      }}
      {...rest}
    />
  );
}
