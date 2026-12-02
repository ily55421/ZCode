import { lazy, Suspense, useEffect, type ComponentProps } from "react";
import { ArrowLeft, LoaderCircle } from "lucide-react";
import { Button } from "@/components/ui/button.js";
import { DesktopWindowControls } from "@/DesktopWindowControls.js";
import { ServiceProvider } from "@/hooks/useServices.js";
import { useZCodeIntl } from "@/i18n/IntlProvider.js";
import { logger } from "@/logger.js";
import type { WorkspaceSettingsLayerProps } from "@/root/types.js";

const AsyncSettingsPage = lazy(() =>
  import("@/SettingsPage.js").then(({ SettingsPage }) => ({ default: SettingsPage })),
);

/** 设置页首次进入时加载模块；关闭后重开复用浏览器已加载的 chunk。 */
export function DeferredSettingsPage(props: ComponentProps<typeof AsyncSettingsPage>) {
  const { intl } = useZCodeIntl();
  return (
    <Suspense
      fallback={
        <div
          className="relative flex h-full min-h-0 items-center justify-center gap-2 bg-background text-ui-sm text-foreground-subtle"
          role="status"
          aria-busy="true"
          data-testid="settings-page-loading"
        >
          {props.onBack ? (
            <Button
              variant="ghost"
              size="icon-md"
              className="absolute left-4 top-4"
              aria-label={intl.formatMessage({ id: "workspace.backToWorkspace" })}
              onClick={props.onBack}
            >
              <ArrowLeft className="size-4" />
            </Button>
          ) : null}
          {props.isDesktop && !props.isMacDesktop ? (
            <div className="absolute right-4 top-4">
              <DesktopWindowControls />
            </div>
          ) : null}
          <LoaderCircle className="size-4 animate-spin" aria-hidden="true" />
          <span>{intl.formatMessage({ id: "common.loading" })}</span>
        </div>
      }
    >
      <AsyncSettingsPage {...props} />
    </Suspense>
  );
}

export function WorkspaceSettingsLayer({
  workspaceScopedServices,
  isDesktop,
  isMacDesktop,
  isWindowsDesktop,
  isWebRemoteControl,
  windowsWindowControlsRightPaddingPx,
  captionWorkspacePath,
  onBack,
  onOpenTask,
  onCreateTask,
  onOpenWorkspace,
  onOpenRemoteWorkspace,
  allowOpenWorkspace,
  onLogin,
  onLogout,
  user,
}: WorkspaceSettingsLayerProps) {
  useEffect(() => {
    logger.info("[Root] settings layer mounted");
    return () => {
      logger.info("[Root] settings layer unmounted");
    };
  }, []);

  return (
    <div className="absolute inset-0 z-10">
      {workspaceScopedServices ? (
        <ServiceProvider services={workspaceScopedServices}>
          <DeferredSettingsPage
            isDesktop={isDesktop}
            isMacDesktop={isMacDesktop}
            isWindowsDesktop={isWindowsDesktop}
            isWebRemoteControl={isWebRemoteControl}
            windowsWindowControlsRightPaddingPx={windowsWindowControlsRightPaddingPx}
            captionWorkspacePath={captionWorkspacePath}
            onBack={onBack}
            onOpenTask={onOpenTask}
            onCreateTask={onCreateTask}
            onOpenWorkspace={onOpenWorkspace}
            onOpenRemoteWorkspace={onOpenRemoteWorkspace}
            allowOpenWorkspace={allowOpenWorkspace}
            onLogin={onLogin}
            onLogout={onLogout}
            user={user}
          />
        </ServiceProvider>
      ) : (
        <DeferredSettingsPage
          isDesktop={isDesktop}
          isMacDesktop={isMacDesktop}
          isWindowsDesktop={isWindowsDesktop}
          isWebRemoteControl={isWebRemoteControl}
          windowsWindowControlsRightPaddingPx={windowsWindowControlsRightPaddingPx}
          captionWorkspacePath={captionWorkspacePath}
          onBack={onBack}
          onOpenTask={onOpenTask}
          onCreateTask={onCreateTask}
          onOpenWorkspace={onOpenWorkspace}
          onOpenRemoteWorkspace={onOpenRemoteWorkspace}
          allowOpenWorkspace={allowOpenWorkspace}
          onLogin={onLogin}
          onLogout={onLogout}
          user={user}
        />
      )}
    </div>
  );
}
