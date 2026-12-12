# New Task Empty State Logo

## 背景

New Task 的空状态标题是用户进入项目后开始创建任务的首屏提示，需要在不影响文本可读性和布局稳定性的前提下增加 ZCodeX 品牌标识。

## 方案

- 在 `ChatViewEmptyState` 文本背后加入装饰性 ZCodeX logo 图片（`packages/ui/src/assets/zcodex-logo.svg`）。
- Logo 图片自带深色圆角底与固定的多色标志，深浅主题使用同一张图片，不区分线框变体。
- Logo 外层容器保持 `5:4` 比例，图片以 `object-contain` 居中放置，移动端通过 `min(72vw, 25rem)` 自适应收缩，避免横向溢出。
- Logo 叠加 `opacity-35 dark:opacity-70`，比正文 `foreground` 降低层级。浅色主题压到水印级，是因为新标志自带不透明深色底，按深色主题的 `opacity-70` 渲染会变成一整块灰底压住问候语。
- Logo 外层容器固定 `5:4` 比例，通过 Tailwind arbitrary properties 设置标准 CSS mask 和 `-webkit-mask-image`，用径向遮罩让标志四周整体淡出，兼容 Electron/Chromium 渲染路径。
- Logo 相对标题中心上移 `-mt-10`，让装饰图形主要停留在标题背后和上方，减少底部淡出区域对输入区的视觉干扰。
- Logo 使用 `aria-hidden` 和 `pointer-events-none`，不参与可访问性朗读，也不拦截输入。
- 文本使用更高层级覆盖在 logo 上方，采用 `text-3xl` 衬线字体增强空状态的品牌感，保持现有国际化文案和布局不变。
