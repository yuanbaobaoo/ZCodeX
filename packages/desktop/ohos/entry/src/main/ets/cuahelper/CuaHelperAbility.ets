import { UIAbility } from '@kit.AbilityKit';
import { window } from '@kit.ArkUI';
import { hilog } from '@kit.PerformanceAnalysisKit';
import Want from '@ohos.app.ability.Want';
import { ComputerControlService } from 'cua';

const TAG: string = 'CuaHelperAbility';

// 权限类自检要等窗口就绪：onCreate 阶段 ability 未前台，user_grant 授权弹窗会被系统忽略。
const SELF_TEST_UI_DELAY_MS: number = 4000;

// CUA 独立进程宿主（spec 06）：process=":cua"。
// 只初始化文件桥与输入/截图服务；窗口创建后立即最小化，避免抢前台。
export default class CuaHelperAbility extends UIAbility {
  // 自检必须排在 init 之后：bridgeDir 与 ability context 由 init 建立，提前执行只会落在空路径（spec 06）。
  onCreate(want: Want): void {
    hilog.info(0x0000, TAG, 'onCreate');
    ComputerControlService.getInstance().init(this.context).then((): void => {
      this.runSelfTestIfRequested(want);
    }).catch((err: Error): void => {
      hilog.error(0x0000, TAG, 'init failed: %{public}s', err.message ?? String(err));
    });
  }

  // 宿主 `aa start ... --ps zcode.selftest <kind>` 的自检入口：跑生产路径并落 hilog（spec 06）。
  private runSelfTestIfRequested(want: Want): void {
    const raw = want.parameters?.['zcode.selftest'];
    if (typeof raw !== 'string' || raw.length === 0) {
      return;
    }
    const service = ComputerControlService.getInstance();
    hilog.info(0x0000, TAG, 'selftest requested: %{public}s', raw);
    if (raw === 'perm') {
      setTimeout((): void => {
        service.runPermissionSelfTest().catch((err: Error) => {
          hilog.error(0x0000, TAG, 'selftest perm threw: %{public}s', err.message ?? String(err));
        });
      }, SELF_TEST_UI_DELAY_MS);
      return;
    }
    if (raw === 'control') {
      setTimeout((): void => {
        service.runControlPermissionSelfTest().catch((err: Error) => {
          hilog.error(0x0000, TAG, 'selftest control threw: %{public}s', err.message ?? String(err));
        });
      }, SELF_TEST_UI_DELAY_MS);
      return;
    }
    if (raw === 'record') {
      service.runRecordSelfTest().catch((err: Error) => {
        hilog.error(0x0000, TAG, 'selftest record threw: %{public}s', err.message ?? String(err));
      });
      return;
    }
    if (raw === 'screenshot') {
      service.runScreenshotSelfTest().catch((err: Error) => {
        hilog.error(0x0000, TAG, 'selftest screenshot threw: %{public}s', err.message ?? String(err));
      });
      return;
    }
    if (raw.startsWith('launch:')) {
      const bundleName = raw.slice('launch:'.length);
      service.runLaunchSelfTest(bundleName).catch((err: Error) => {
        hilog.error(0x0000, TAG, 'selftest launch threw: %{public}s', err.message ?? String(err));
      });
      return;
    }
    hilog.warn(0x0000, TAG, 'unknown selftest kind: %{public}s', raw);
  }

  onWindowStageCreate(windowStage: window.WindowStage): void {
    try {
      windowStage.getMainWindowSync().minimize();
    } catch (err) {
      hilog.warn(0x0000, TAG, 'minimize helper window failed: %{public}s', JSON.stringify(err));
    }
  }

  onDestroy(): void {
    hilog.info(0x0000, TAG, 'onDestroy');
    ComputerControlService.getInstance().dispose();
  }
}
