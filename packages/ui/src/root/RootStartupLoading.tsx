import type { ReactNode } from "react";
import { cn } from "@/components/lib/utils.js";
import zcodexLogoUrl from "@/assets/zcodex-logo.svg";
import "@/root/startupLogo.css";

interface RootStartupLoadingProps {
  label: string;
  children?: ReactNode;
  busy?: boolean;
}

export function RootStartupLoading({ label, children, busy = true }: RootStartupLoadingProps) {
  return (
    <div
      // Web 端全局 html/body/#root 为 Electron 透明背景让路，React 接管后会替换 HTML 启动壳。
      // 这里必须由阻塞态自身承接主题背景，否则远控链接会在 Root 恢复期间继续露出浏览器白底。
      className="flex h-full min-h-dvh flex-col items-center justify-center gap-6 bg-background text-foreground"
      role="status"
      aria-busy={busy}
      aria-label={label}
      data-testid="root-startup-loading"
    >
      <ZCodeStartupLogoBadge />
      {children}
    </div>
  );
}

/**
 * 初始化与引导共用品牌图标。新 logo 自带深色圆角底，直接铺满徽标；
 * 尺寸档位与 data-desktop-logo-badge 测试钩子保持不变。
 */
export function ZCodeStartupLogoBadge({
  animated = true,
  size = "default",
}: {
  animated?: boolean;
  size?: "default" | "titlebar";
}) {
  return (
    <div
      data-desktop-logo-badge={size === "titlebar" ? "true" : undefined}
      className={cn(
        "relative flex items-center justify-center",
        size === "titlebar" ? "size-5" : "size-24",
      )}
    >
      <ZCodeStartupLogo
        className={cn("size-full", size === "titlebar" ? "drop-shadow-sm" : "drop-shadow-xl")}
        animated={animated}
      />
    </div>
  );
}

export function ZCodeStartupLogo({
  className,
  animated = true,
}: {
  className?: string;
  animated?: boolean;
}) {
  return (
    <img
      src={zcodexLogoUrl}
      alt=""
      aria-hidden="true"
      draggable={false}
      className={cn(
        "shrink-0 select-none object-contain",
        animated && "zcodex-logo-breathe",
        className,
      )}
    />
  );
}
