import { mkdirSync } from "node:fs";
import { join } from "node:path";

// 平台 /tmp 可写（expert 组 2770），但它是跨进程共享的真实 userdata、不随应用清理；
// 改用沙箱内的 .zcode/tmp：与应用数据同文件系统，卸载即随沙箱清空（impl-03/impl-04）。
export function ohosTmpDirPath(sandboxBase: string): string {
  return join(sandboxBase, ".zcode", "tmp");
}

export function ensureOhosTmpDir(sandboxBase: string): string | undefined {
  const dir = ohosTmpDirPath(sandboxBase);
  try {
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    return dir;
  } catch {
    return undefined;
  }
}

// AF_UNIX 路径型 bind 在 /storage/Users 被虚拟化层拦截（EPERM，真机实证 znr-*.sock），
// socket 必须落在应用 el2 区；TMPDIR 与 socket 目录都落应用沙箱，互不跟随。
export function ohosSocketDirPath(): string {
  return "/data/storage/el2/base/files/tmp";
}

export function ensureOhosSocketDir(): string | undefined {
  const dir = ohosSocketDirPath();
  try {
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    return dir;
  } catch {
    return undefined;
  }
}
