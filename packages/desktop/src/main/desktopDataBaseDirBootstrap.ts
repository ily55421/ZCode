import { existsSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { setDataBaseDir } from "@zcode/services/node";
import { ZCODE_CREDENTIALS_FILE_ENV } from "@zcode/shared/credential-security";

export function resolveDesktopProfileHomeDir(): string {
  return process.env.ZCODE_DESKTOP_HOME_DIR?.trim() || join(homedir(), ".zcodex");
}

export function resolveBootstrapSettingsFile(
  homePath: string = resolveDesktopProfileHomeDir(),
): string {
  return join(homePath, ".zcode", "v2", "setting.json");
}

export function extractBootstrapDataBaseDir(rawValue: unknown): string | null {
  if (!rawValue || typeof rawValue !== "object") {
    return null;
  }

  const dataBaseDir = (rawValue as { dataBaseDir?: unknown }).dataBaseDir;
  if (typeof dataBaseDir !== "string") {
    return null;
  }

  const trimmed = dataBaseDir.trim();
  return trimmed.length > 0 ? trimmed : null;
}

function readBootstrapDataBaseDirFromDisk(
  settingsFile: string = resolveBootstrapSettingsFile(),
): string | null {
  if (!existsSync(settingsFile)) {
    return null;
  }

  try {
    const raw = readFileSync(settingsFile, "utf-8");
    return extractBootstrapDataBaseDir(JSON.parse(raw));
  } catch {
    return null;
  }
}

export function applyEarlyDataBaseDirBootstrap(): string | null {
  // Bug 原因（评审 CR-01）：ZCODE_CREDENTIALS_FILE 是 Source Server Core 的进程装配，凭据路径解析
  // 会优先采用它。Desktop 从设置了该变量的 shell / launchctl 环境启动时，Main cipher、Host 凭据服务
  // 与 Agent 会整体改用外部指定的凭据库（例如 Server 自有库）。Desktop 不是该变量的合法来源，
  // 在任何凭据读写方创建、Host fork 之前删除一次，Main、Host 与 Agent 都只用 Desktop 数据根。
  delete process.env[ZCODE_CREDENTIALS_FILE_ENV];
  // 官方与分支共存时不能读取官方设置或数据库；复用 Desktop home 和 dataBaseDir 隔离接口。
  const profileHomeDir = resolveDesktopProfileHomeDir();
  process.env.ZCODE_DESKTOP_HOME_DIR = profileHomeDir;
  const dataBaseDir =
    readBootstrapDataBaseDirFromDisk() ??
    (process.env.ZCODE_DATA_BASE_DIR?.trim() || profileHomeDir);
  setDataBaseDir(dataBaseDir);
  return dataBaseDir;
}
