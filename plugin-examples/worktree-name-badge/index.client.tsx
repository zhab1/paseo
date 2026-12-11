import { useSyncExternalStore } from "react";
import type {
  PluginClientContext,
  PluginWorkspaceRowBadgeItemProps,
} from "@getpaseo/plugin/client";
import { StyleSheet, Text, View } from "react-native";
import { Icon } from "@getpaseo/plugin/client/ui";
import { observeWorktreeNames } from "./client/directory";

function softBlue(foregroundMuted: string): string {
  if (!/^#[0-9a-f]{6}$/i.test(foregroundMuted)) return foregroundMuted;
  // Shift the theme's muted foreground toward blue while keeping its brightness close.
  const channelShifts = [
    [1, -16],
    [3, 2],
    [5, 24],
  ] as const;
  const hex = channelShifts.map(([offset, shift]) => {
    const channel = Number.parseInt(foregroundMuted.slice(offset, offset + 2), 16) + shift;
    return Math.min(255, Math.max(0, channel)).toString(16).padStart(2, "0");
  });
  return "#" + hex.join("");
}

export default function contribute(client: PluginClientContext) {
  if (!client.addWorkspaceRowBadgeItem) return () => {};
  const names = observeWorktreeNames(client.paseo);

  function WorktreeName({ workspaceId, theme }: PluginWorkspaceRowBadgeItemProps) {
    const name = useSyncExternalStore(names.subscribe, () => names.get(workspaceId));
    if (!name) return null;
    const color = softBlue(theme.colors.foregroundMuted);
    return (
      <View
        accessibilityLabel={name}
        style={{
          flexDirection: "row",
          alignItems: "center",
          gap: 3,
          borderColor: theme.colors.border,
          borderWidth: StyleSheet.hairlineWidth,
          borderRadius: 6,
          paddingHorizontal: 4,
          minWidth: 0,
          flexShrink: 1,
        }}
      >
        <Icon icon="MessageCircle" color={color} size={12} />
        <Text numberOfLines={1} style={{ color, fontSize: 12, lineHeight: 16, flexShrink: 1 }}>
          {name}
        </Text>
      </View>
    );
  }

  const remove = client.addWorkspaceRowBadgeItem({
    id: "worktree-name",
    title: "Worktree name",
    icon: "FolderGit2",
    Component: WorktreeName,
  });
  return () => {
    remove();
    names.close();
  };
}
