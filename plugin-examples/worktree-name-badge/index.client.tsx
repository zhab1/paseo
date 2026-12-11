import { useMemo, useSyncExternalStore } from "react";
import type {
  PluginClientContext,
  PluginWorkspaceRowBadgeItemProps,
} from "@getpaseo/plugin/client";
import { StyleSheet, Text, View } from "react-native";
import { Icon } from "@getpaseo/plugin/client/ui";
import { observeWorktreeNames } from "./client/directory";

function softBlue(foregroundMuted: string): string {
  if (!/^#(?:[0-9a-f]{3}|[0-9a-f]{6}|[0-9a-f]{8})$/i.test(foregroundMuted)) {
    return foregroundMuted;
  }
  const hex = foregroundMuted.slice(1);
  const normalized = hex.length === 3 ? [...hex].map((digit) => digit + digit).join("") : hex;
  const red = Number.parseInt(normalized.slice(0, 2), 16);
  const green = Number.parseInt(normalized.slice(2, 4), 16);
  const blue = Number.parseInt(normalized.slice(4, 6), 16);
  // Keep the theme's approximate brightness and give the text a consistent blue tint.
  const brightness = Math.round(0.2126 * red + 0.7152 * green + 0.0722 * blue);
  const channels = [-19, 3, 24].map((shift) => {
    const channel = brightness + shift;
    return Math.min(255, Math.max(0, channel)).toString(16).padStart(2, "0");
  });
  return "#" + channels.join("") + normalized.slice(6);
}

export default function contribute(client: PluginClientContext) {
  if (!client.addWorkspaceRowBadgeItem) return () => {};
  const names = observeWorktreeNames(client.paseo);

  function WorktreeName({ workspaceId, theme }: PluginWorkspaceRowBadgeItemProps) {
    const name = useSyncExternalStore(names.subscribe, () => names.get(workspaceId));
    const color = softBlue(theme.colors.foregroundMuted);
    const borderColor = theme.colors.border;
    const styles = useMemo(
      () =>
        StyleSheet.create({
          pill: {
            flexDirection: "row",
            alignItems: "center",
            gap: 3,
            borderColor,
            borderWidth: StyleSheet.hairlineWidth,
            borderRadius: 6,
            paddingHorizontal: 4,
            minWidth: 0,
            flexShrink: 1,
          },
          text: { color, fontSize: 12, lineHeight: 16, flexShrink: 1 },
        }),
      [borderColor, color],
    );
    return name ? (
      <View accessibilityLabel={name} style={styles.pill}>
        <Icon icon="MessageCircle" color={color} size={12} />
        <Text numberOfLines={1} style={styles.text}>
          {name}
        </Text>
      </View>
    ) : null;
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
