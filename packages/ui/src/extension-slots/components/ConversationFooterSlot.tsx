import { memo } from "react";
import { Button } from "@/components/ui/button.js";
import { ControlHintTooltip } from "@/ControlHintTooltip.js";
import { useZCodeIntl } from "@/i18n/IntlProvider.js";
import { resolveLocalizedText } from "@/extension-slots/domain/slotSelectors.js";
import { useConversationFooterSlot } from "@/extension-slots/adapters/useExtensionSlots.js";
import { resolveExtensionIcon } from "@/extension-slots/components/extensionIcons.js";
import type {
  ConversationFooterSlotProps,
  ExtensionSlotEntry,
} from "@/extension-slots/contract.js";

/**
 * conversation.footer 插槽：对话 bottom dock 最底部的全宽会话统计行。
 * 只在桌面本机 Host 提供扩展门面且扩展设置了 text 时渲染；插件只提供数据。
 */
function ConversationFooterSlotImpl(props: ConversationFooterSlotProps) {
  const model = useConversationFooterSlot(props);
  if (!model || model.items.length === 0) return null;
  return (
    <div
      role="status"
      aria-live="polite"
      data-testid="conversation-footer-slot"
      className="pointer-events-auto flex w-full min-w-0 items-center border-t border-border/60 bg-surface/95 px-3 py-1 text-ui-sm text-foreground-subtle backdrop-blur-sm"
    >
      <div className="mx-auto flex w-full min-w-0 items-center justify-center gap-1 overflow-hidden">
        {model.items.map((entry) => (
          <ConversationFooterItem key={entry.item.id} entry={entry} runCommand={model.runCommand} />
        ))}
      </div>
    </div>
  );
}

function ConversationFooterItem({
  entry,
  runCommand,
}: {
  entry: ExtensionSlotEntry;
  runCommand: (commandId: string) => void;
}) {
  const { locale } = useZCodeIntl();
  const { item, value } = entry;
  const Icon = resolveExtensionIcon(item.icon);
  const title = resolveLocalizedText(item.title, locale);
  const tooltip = value.tooltip || title || value.text || "";
  return (
    <ControlHintTooltip title={tooltip}>
      <Button
        type="button"
        variant="ghost"
        size="default"
        data-extension-item={item.id}
        aria-label={tooltip}
        onClick={item.target.kind === "command" ? () => runCommand(item.target.id) : undefined}
        className="min-w-0 max-w-full shrink justify-center gap-1 rounded-md px-1.5 py-0 text-ui-sm text-foreground-subtle hover:bg-surface-hover"
      >
        <Icon className="size-3.5 shrink-0" aria-hidden />
        <span className="truncate whitespace-nowrap tabular-nums" data-footer-stat-text>
          {value.text}
        </span>
      </Button>
    </ControlHintTooltip>
  );
}

export const ConversationFooterSlot = memo(ConversationFooterSlotImpl);
