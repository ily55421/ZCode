import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { seedProviderReadinessHistoryFixture } from "./provider-readiness-history-fixture.js";

export const APP_USAGE_E2E_PROVIDER = "e2e-usage-provider";

/** 自然日 fixture 使用各日期的当地零时，不能用固定24小时回退代替日历运算。 */
export function appUsageE2EDay(daysAgo: number, now = new Date()): string {
  const day = new Date(now);
  day.setDate(day.getDate() - daysAgo);
  return `${day.getFullYear()}-${String(day.getMonth() + 1).padStart(2, "0")}-${String(day.getDate()).padStart(2, "0")}`;
}

function dayStart(daysAgo: number, now: number): number {
  const day = new Date(now);
  day.setDate(day.getDate() - daysAgo);
  day.setHours(0, 0, 0, 0);
  return day.getTime();
}

export async function seedAppUsageE2EFixture(options: {
  cliEntryPoint: string;
  e2eHomeDir: string;
  workspacePath: string;
}): Promise<void> {
  const now = Date.now();
  await seedHistory(options, "sess_e2e_usage_primary", "E2E App Usage Primary");
  await seedHistory(options, "sess_e2e_usage_secondary", "E2E App Usage Secondary");

  const database = new DatabaseSync(appUsageDatabasePath(options.e2eHomeDir));
  try {
    database.exec("begin immediate");
    insertUsage(database, {
      id: "usage-primary-alpha",
      modelId: "e2e-model-alpha",
      sessionId: "sess_e2e_usage_primary",
      startedAt: dayStart(1, now),
      tokens: 1_200,
      turnId: "turn-primary-alpha",
      durationMs: 60 * 60 * 1000,
    });
    insertUsage(database, {
      id: "usage-primary-beta",
      modelId: "e2e-model-beta",
      sessionId: "sess_e2e_usage_primary",
      startedAt: dayStart(2, now),
      tokens: 800,
      turnId: "turn-primary-beta",
      durationMs: 30 * 60 * 1000,
    });
    insertUsage(database, {
      id: "usage-secondary-gamma",
      modelId: "e2e-model-gamma",
      sessionId: "sess_e2e_usage_secondary",
      startedAt: dayStart(10, now),
      tokens: 2_000,
      turnId: "turn-secondary-gamma",
      durationMs: 20 * 60 * 1000,
    });
    insertUsage(database, {
      id: "usage-secondary-old",
      modelId: "e2e-model-old",
      sessionId: "sess_e2e_usage_secondary",
      startedAt: dayStart(45, now),
      tokens: 5_000,
      turnId: "turn-secondary-old",
      durationMs: 10 * 60 * 1000,
    });
    for (let index = 0; index < 5; index += 1) {
      insertUsage(database, {
        id: `usage-extra-${index}`,
        modelId: `e2e-model-extra-${index}`,
        sessionId: "sess_e2e_usage_secondary",
        startedAt: dayStart(3 + index, now),
        tokens: 100 + index,
        turnId: `turn-extra-${index}`,
        durationMs: 60_000,
      });
    }
    database.exec("commit");
  } catch (error) {
    database.exec("rollback");
    throw error;
  } finally {
    database.close();
  }
}

export function clearAppUsageE2EFixture(e2eHomeDir: string): void {
  const database = new DatabaseSync(appUsageDatabasePath(e2eHomeDir));
  try {
    database.exec("delete from tool_usage; delete from turn_usage; delete from model_usage;");
  } finally {
    database.close();
  }
}

async function seedHistory(
  options: { cliEntryPoint: string; e2eHomeDir: string; workspacePath: string },
  sessionId: string,
  title: string,
): Promise<void> {
  await seedProviderReadinessHistoryFixture({
    ...options,
    history: {
      assistantInputTokens: 0,
      assistantOutputTokens: 0,
      assistantText: `${sessionId} assistant history`,
      modelId: "e2e-model-alpha",
      runtimeProviderId: APP_USAGE_E2E_PROVIDER,
      sessionId,
      taskProviderId: "glm",
      title,
      userText: `${sessionId} user history`,
    },
  });
}

function appUsageDatabasePath(e2eHomeDir: string): string {
  return join(e2eHomeDir, ".zcode", "cli", "db", "db.sqlite");
}

function insertUsage(
  database: DatabaseSync,
  input: {
    durationMs: number;
    id: string;
    modelId: string;
    providerId?: string;
    sessionId: string;
    startedAt: number;
    tokens: number;
    turnId: string;
  },
): void {
  database
    .prepare(
      `insert into model_usage (
        id, logical_request_id, session_id, turn_id, query_source, provider_id, model_id,
        status, started_at, completed_at, duration_ms, input_tokens, output_tokens,
        computed_total_tokens
      ) values (?, ?, ?, ?, 'main_turn', ?, ?, 'completed', ?, ?, ?, ?, ?, ?)`,
    )
    .run(
      input.id,
      `request-${input.id}`,
      input.sessionId,
      input.turnId,
      input.providerId ?? APP_USAGE_E2E_PROVIDER,
      input.modelId,
      input.startedAt,
      input.startedAt + input.durationMs,
      input.durationMs,
      Math.floor(input.tokens * 0.8),
      input.tokens - Math.floor(input.tokens * 0.8),
      input.tokens,
    );
  database
    .prepare(
      `insert into turn_usage (
        session_id, turn_id, status, started_at, completed_at, duration_ms,
        model_request_count, input_tokens, output_tokens, computed_total_tokens
      ) values (?, ?, 'completed', ?, ?, ?, 1, ?, ?, ?)`,
    )
    .run(
      input.sessionId,
      input.turnId,
      input.startedAt,
      input.startedAt + input.durationMs,
      input.durationMs,
      Math.floor(input.tokens * 0.8),
      input.tokens - Math.floor(input.tokens * 0.8),
      input.tokens,
    );
}

export const APP_USAGE_DETAILS_E2E = {
  modelId: "e2e-shared-model",
  providerA: "e2e-provider-a",
  providerB: "e2e-provider-b",
  projectCount: 23,
  projectSessionCount: 25,
  modelATokens: 2_793,
  projectTokens: 340,
  providerBTokens: 777,
  windowTokens: 3_611,
  lifetimeTokens: 8_611,
  deletedTitle: "E2E_PRIVATE_DELETED_TITLE",
  deletedPath: "E2E_PRIVATE_DELETED_PATH",
} as const;

/**
 * pending 专用数据集：在已迁移的隔离 HOME 中使用，不扩大正式 fixture 的9510总量。
 * 23个同basename项目与单项目25个会话分别越过默认20条分页边界；模型身份故意同名。
 */
export function seedAppUsageDetailsE2EFixture(e2eHomeDir: string): void {
  const database = new DatabaseSync(appUsageDatabasePath(e2eHomeDir));
  const now = Date.now();
  try {
    database.exec("pragma busy_timeout = 10000; begin immediate");
    database.exec("delete from tool_usage; delete from turn_usage; delete from model_usage;");
    // 仅清理本数据集的 session；不删除运行时或其他 fixture 的会话事实。
    database.prepare("delete from session where id like 'sess_e2e_usage_details_%'").run();
    const session = (suffix: string, project: number, deleted = false): string => {
      const id = `sess_e2e_usage_details_${suffix}`;
      database
        .prepare(`insert into session (
        id, project_id, slug, directory, path, title, version, time_created, time_updated, time_deleted
      ) values (?, ?, ?, ?, ?, ?, 'e2e', ?, ?, ?)`)
        .run(
          id,
          `e2e-usage-project-${String(project).padStart(2, "0")}`,
          id,
          deleted
            ? `/${APP_USAGE_DETAILS_E2E.deletedPath}/same-name`
            : `/e2e/project-${project}/same-name`,
          deleted
            ? `/${APP_USAGE_DETAILS_E2E.deletedPath}/same-name`
            : `/e2e/project-${project}/same-name`,
          deleted ? APP_USAGE_DETAILS_E2E.deletedTitle : `E2E_USAGE_SESSION_${suffix}`,
          dayStart(1, now),
          dayStart(1, now) + 1_000,
          deleted ? now : null,
        );
      return id;
    };
    const usage = (
      id: string,
      sessionId: string,
      tokens: number,
      providerId: string = APP_USAGE_DETAILS_E2E.providerA,
      modelId: string = APP_USAGE_DETAILS_E2E.modelId,
      daysAgo = 1,
    ): void => {
      insertUsage(database, {
        id,
        sessionId,
        tokens,
        providerId,
        modelId,
        turnId: `turn-${id}`,
        durationMs: 1_000,
        startedAt: dayStart(daysAgo, now),
      });
    };
    for (let index = 0; index < APP_USAGE_DETAILS_E2E.projectCount; index += 1) {
      usage(`details-project-${index}`, session(`project_${index}`, index), 100 + index);
    }
    for (let index = 0; index < 24; index += 1) {
      usage(
        `details-session-${index}`,
        session(`page_${String(index).padStart(2, "0")}`, 0, index === 23),
        10,
      );
    }
    usage("details-provider-b", session("provider_b", 0), 777, APP_USAGE_DETAILS_E2E.providerB);
    const extraSession = session("extras", 30);
    for (let index = 1; index <= 8; index += 1) {
      usage(
        `details-extra-${index}`,
        extraSession,
        index,
        APP_USAGE_DETAILS_E2E.providerA,
        `e2e-extra-model-${index}`,
      );
    }
    // SQLite原始身份列不允许null；空字符串是查询层需归入未知身份桶的历史记录。
    usage("details-unknown", extraSession, 5, "", "");
    usage(
      "details-history",
      session("history", 40),
      5_000,
      APP_USAGE_DETAILS_E2E.providerA,
      "e2e-history-model",
      400,
    );
    // 重试与cache/reasoning拆分项不改变Token总量；调用次数应比turn多1。
    database.exec(`update model_usage set status = 'error', input_tokens = 0,
      output_tokens = 0, computed_total_tokens = 0 where id = 'details-project-0';
      insert into model_usage (id, logical_request_id, attempt_index, session_id, turn_id,
        query_source, provider_id, model_id, status, started_at, completed_at, duration_ms,
        input_tokens, output_tokens, computed_total_tokens, reasoning_tokens, cache_read_input_tokens,
        cache_creation_input_tokens)
      select 'details-retry', logical_request_id, 1, session_id, turn_id, 'main_turn',
        provider_id, model_id, 'completed', started_at, completed_at, duration_ms,
        80, 20, 100, 10, 40, 30 from model_usage where id = 'details-project-0';
      update turn_usage set model_request_count = 2, model_retry_count = 1
        where turn_id = 'turn-details-project-0';
      commit`);
  } catch (error) {
    database.exec("rollback");
    throw error;
  } finally {
    database.close();
  }
}

/** 刷新用例只增加既有turn的真实输入Token，便于同时核对累计、窗口和已打开明细。 */
export function incrementAppUsageDetailsE2EFixture(e2eHomeDir: string): void {
  const database = new DatabaseSync(appUsageDatabasePath(e2eHomeDir));
  try {
    database.exec(`pragma busy_timeout = 10000; begin immediate;
      update model_usage set input_tokens = input_tokens + 1,
        computed_total_tokens = computed_total_tokens + 1 where id = 'details-retry';
      update turn_usage set input_tokens = input_tokens + 1,
        computed_total_tokens = computed_total_tokens + 1 where turn_id = 'turn-details-project-0';
      commit`);
  } catch (error) {
    database.exec("rollback");
    throw error;
  } finally {
    database.close();
  }
}
