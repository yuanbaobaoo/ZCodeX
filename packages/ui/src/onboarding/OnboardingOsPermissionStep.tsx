import { useZCodeIntl } from "@/i18n/IntlProvider.js";
import { Button } from "@/components/ui/button.js";
import type { OhosFullDiskAccessStatus } from "@zcode/shared";

/**
 * 职业引导第 4 步「鸿蒙系统」（impl-04）：两项互不等价的文件访问状态。
 *
 * - 用户目录访问：判据是真实 home 是否实际可读（用户目录权限随装机授予，无用户开关）。
 * - 访问全盘文件：可选增强，系统设置里的手动开关，只影响公共路径是否免弹窗。
 *
 * 两者都不决定终端与 Agent 是否可用。
 */
export function OnboardingOsPermissionStep(props: {
  status: OhosFullDiskAccessStatus | undefined;
  saving: boolean;
  onRequest: () => void;
}) {
  const { intl } = useZCodeIntl();
  const granted = props.status?.granted ?? false;
  const realHomeReadable = props.status?.realHomeReadable ?? false;
  return (
    <div className="mt-8 space-y-3">
      <div className="rounded-xl border border-card-border bg-card p-5 dark:bg-surface/40">
        <div className="flex items-center justify-between gap-4">
          <span className="text-ui-base font-medium">
            {intl.formatMessage({ id: "occupationOnboarding.osUserFileTitle" })}
          </span>
          <span
            className={
              realHomeReadable ? "text-ui-base text-success" : "text-ui-base text-foreground-subtle"
            }
          >
            {intl.formatMessage({
              id: realHomeReadable
                ? "occupationOnboarding.osUserFileAvailable"
                : "occupationOnboarding.osUserFileUnavailable",
            })}
          </span>
        </div>
        <p className="mt-2 text-ui-sm leading-relaxed text-foreground-subtle">
          {intl.formatMessage({ id: "occupationOnboarding.osUserFileBody" })}
        </p>
      </div>
      <div className="rounded-xl border border-card-border bg-card p-5 dark:bg-surface/40">
        <div className="flex items-center justify-between gap-4">
          <span className="text-ui-base font-medium">
            {intl.formatMessage({ id: "occupationOnboarding.osFullDiskTitle" })}
          </span>
          <span
            className={
              granted ? "text-ui-base text-success" : "text-ui-base text-foreground-subtle"
            }
          >
            {intl.formatMessage({
              id: granted
                ? "occupationOnboarding.osStatusGranted"
                : "occupationOnboarding.osStatusDenied",
            })}
          </span>
        </div>
        <p className="mt-2 text-ui-sm leading-relaxed text-foreground-subtle">
          {intl.formatMessage({ id: "occupationOnboarding.osFullDiskBody" })}
        </p>
        <Button
          type="button"
          variant="outline"
          className="mt-4 h-10 rounded-xl px-5 text-ui-base"
          disabled={props.saving || granted}
          onClick={props.onRequest}
        >
          {intl.formatMessage({ id: "occupationOnboarding.osJump" })}
        </Button>
      </div>
    </div>
  );
}
