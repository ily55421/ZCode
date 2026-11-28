import {
  ENTER_PLAN_MODE_TOOL_NAME,
  EXIT_PLAN_MODE_TOOL_NAME,
  type CollaborationMode,
} from "@zcode/contracts";

interface PlanModeTransitionContext {
  toolName: string;
  mode: CollaborationMode;
  planEnabled?: boolean;
  prePlanMode?: Exclude<CollaborationMode, "plan">;
}

export interface PlanModeTransitionPermission {
  behavior: "allow" | "deny";
  reason: string;
  ruleId: string;
}

export function resolvePlanModeTransitionPermission(
  context: PlanModeTransitionContext,
): PlanModeTransitionPermission | undefined {
  if (context.toolName === ENTER_PLAN_MODE_TOOL_NAME) {
    return {
      behavior: "allow",
      reason: "EnterPlanMode switches to plan mode without a permission prompt",
      ruleId: "tool.plan.enter",
    };
  }

  if (
    context.toolName === EXIT_PLAN_MODE_TOOL_NAME &&
    !(context.planEnabled ?? context.mode === "plan")
  ) {
    return {
      behavior: "deny",
      reason: "ExitPlanMode can only be used while plan mode is active",
      ruleId: "mode.plan.exitOnly",
    };
  }

  // 原因：Exit 的交互声明早于 yolo 放行，完全访问也会卡在计划审批。
  // 只为已开启 Plan 的退出自动批准；不能前移全局 yolo，绕过其他交互或 Plan 写入限制。
  const permissionMode = context.mode === "plan" ? context.prePlanMode : context.mode;
  if (context.toolName === EXIT_PLAN_MODE_TOOL_NAME && permissionMode === "yolo") {
    return {
      behavior: "allow",
      reason: "Full access automatically approves the plan and continues execution",
      ruleId: "tool.plan.exit.yolo",
    };
  }

  return undefined;
}
