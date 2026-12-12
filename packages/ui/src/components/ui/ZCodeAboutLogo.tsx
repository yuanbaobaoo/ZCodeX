import { cn } from "@/components/lib/utils.js";
import zcodexLogoUrl from "@/assets/zcodex-logo.svg";
import { OHOS_GITHUB_REPO_URL, SHOW_ABOUT_EVENT, ZCODE_VERSION } from "@zcode/shared";
import { useEffect, useState } from "react";
import { Button } from "@/components/ui/button.js";
import {
  Dialog,
  DialogContent,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog.js";
import { usePlatform } from "@/hooks/usePlatform.js";
import { useZCodeIntl } from "@/i18n/IntlProvider.js";

/** 产品 logo：深色圆角底 + Z/X 标志，深浅主题通用。 */
export function ZCodeAboutLogo({ className }: { className?: string }) {
  return (
    <img
      src={zcodexLogoUrl}
      alt=""
      aria-hidden="true"
      draggable={false}
      className={cn("shrink-0 select-none object-contain", className)}
    />
  );
}

/** 文字字标：没有独立字标设计稿时用产品名文字承担。 */
export function ZCodeWordmarkLogo({ className }: { className?: string }) {
  return (
    <span
      aria-hidden="true"
      className={cn(
        "shrink-0 whitespace-nowrap text-ui-sm font-semibold leading-none text-current",
        className,
      )}
    >
      ZCodeX
    </span>
  );
}

export function AboutDialog({
  open,
  onOpenChange,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
}) {
  const { intl } = useZCodeIntl();
  const platform = usePlatform();

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="max-w-[320px] gap-0 p-0" showCloseButton={false}>
        <DialogHeader className="sr-only">
          <DialogTitle>{intl.formatMessage({ id: "titleBar.menu.help.about" })}</DialogTitle>
        </DialogHeader>
        <div className="flex flex-col gap-5 p-6">
          <ZCodeAboutLogo className="size-[52px] drop-shadow-md" />
          <div>
            <div className="text-sm font-semibold text-foreground">ZCodeX Desktop App</div>
            <div className="mt-1 text-xs text-foreground-subtle">
              {intl.formatMessage({ id: "about.versionLabel" })} {ZCODE_VERSION}
            </div>
          </div>
          <div className="text-xs text-foreground-subtle">
            <div>GitHub：</div>
            <a
              className="break-all text-primary underline underline-offset-2 [app-region:no-drag]"
              href={OHOS_GITHUB_REPO_URL}
              onClick={(event) => {
                event.preventDefault();
                void platform.openExternal(OHOS_GITHUB_REPO_URL);
              }}
            >
              {OHOS_GITHUB_REPO_URL}
            </a>
          </div>
        </div>
        <DialogFooter className="p-4 pt-0">
          <Button className="w-full" type="button" onClick={() => onOpenChange(false)}>
            {intl.formatMessage({ id: "common.confirm" })}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

export function AboutDialogHost() {
  const [open, setOpen] = useState(false);
  useEffect(() => {
    const show = () => setOpen(true);
    window.addEventListener(SHOW_ABOUT_EVENT, show);
    return () => window.removeEventListener(SHOW_ABOUT_EVENT, show);
  }, []);
  return <AboutDialog open={open} onOpenChange={setOpen} />;
}
