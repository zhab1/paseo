import {
  useCallback,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
} from "react";
import {
  ActivityIndicator,
  Pressable,
  StyleSheet,
  Text,
  View,
  useWindowDimensions,
  type LayoutChangeEvent,
  type PressableStateCallbackType,
  type ScrollView as NativeScrollView,
} from "react-native";
import {
  useComposers,
  type PluginButtonContentProps,
  type PluginClientContext,
} from "@getpaseo/plugin/client";
import { copyText, Icon, ScrollView, useToast } from "@getpaseo/plugin/client/ui";
import { canUseComposer } from "./client/composer";
import { observeAgents } from "./client/directory";
import { History } from "./client/history";

type AgentContent = Extract<PluginButtonContentProps, { context: "agent" }>;
type Colors = PluginButtonContentProps["theme"]["colors"];
type HistoryView = ReturnType<History["snapshot"]>;
const cachedChats = 8;
const pillLabel = "Prompts";

const styles = StyleSheet.create({
  sheet: { paddingHorizontal: 16, paddingVertical: 6, gap: 10 },
  reader: { flexShrink: 0, overflow: "hidden" },
  scroll: { flex: 1, minHeight: 0 },
  scrollContent: { paddingHorizontal: 4, paddingVertical: 2, flexGrow: 1 },
  prompt: { fontSize: 16, lineHeight: 23 },
  notice: { fontSize: 14, marginBottom: 4 },
  empty: { flex: 1, alignItems: "center", justifyContent: "center" },
  emptyText: { fontSize: 15, textAlign: "center" },
  footer: { height: 46, flexDirection: "row", justifyContent: "space-between", gap: 8 },
  button: { height: 46, minWidth: 46, justifyContent: "center", alignItems: "center" },
  iconButton: { borderRadius: 23 },
  textButton: { borderRadius: 12, paddingHorizontal: 8, flexGrow: 1, flexShrink: 1 },
  label: { fontSize: 15, fontWeight: "600" },
});

function sentAt(timestamp: string) {
  const date = new Date(timestamp);
  if (!Number.isFinite(date.getTime())) return "";
  return date.toLocaleString(undefined, {
    month: "short",
    day: "numeric",
    hour: "numeric",
    minute: "2-digit",
  });
}

function headingFor(view: HistoryView) {
  const { prompt, offset, hasOlder, hasNewer, pending, validating, failed, waiting } = view;
  if (failed === "observation" || failed === "validation") return "Couldn’t check history";
  if (validating) return "Checking history…";
  if (waiting === "before") return "Loading older prompt…";
  if (waiting === "after") return "Loading newer prompt…";
  if (failed === "before" && hasOlder) return "Retry older prompt";
  if (failed === "after") return "Retry newer prompt";
  if (!prompt) {
    if (pending) return "Loading…";
    if (failed) return "Couldn’t load";
    return "No prompts yet";
  }
  let position = "Earlier";
  if (!hasNewer) position = "Latest";
  else if (!hasOlder) position = "Oldest";
  else if (offset === 1) position = "1 prompt earlier";
  else if (offset !== null && offset > 1) position = offset + " prompts earlier";
  return [position, sentAt(prompt.timestamp)].filter(Boolean).join(" · ");
}

interface ReaderButtonProps {
  label: string;
  onPress: () => void;
  colors: Colors;
  icon?: string;
  disabled?: boolean;
  primary?: boolean;
  loading?: boolean;
}

function ReaderButton({
  label,
  onPress,
  colors,
  icon,
  disabled,
  primary,
  loading,
}: ReaderButtonProps) {
  const color = primary ? colors.accentForeground : colors.foreground;
  const backgroundColor = primary ? colors.accent : colors.surface2;
  const controls = useMemo(
    () => ({ disabled: Boolean(disabled || loading), busy: Boolean(loading) }),
    [disabled, loading],
  );
  const textStyle = useMemo(() => [styles.label, { color }], [color]);
  const buttonStyle = useCallback(
    ({ pressed }: PressableStateCallbackType) => {
      let opacity = 1;
      if (disabled) opacity = 0.3;
      else if (pressed) opacity = 0.6;
      return [
        styles.button,
        icon ? styles.iconButton : styles.textButton,
        { backgroundColor, opacity },
      ];
    },
    [backgroundColor, disabled, icon],
  );
  let content = (
    <Text numberOfLines={1} style={textStyle}>
      {label}
    </Text>
  );
  if (loading) content = <ActivityIndicator size="small" color={color} />;
  else if (icon) content = <Icon name={icon} size={21} color={color} />;
  return (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={label}
      accessibilityState={controls}
      disabled={controls.disabled}
      onPress={onPress}
      style={buttonStyle}
    >
      {content}
    </Pressable>
  );
}

interface ReaderControlsProps {
  view: HistoryView;
  colors: Colors;
  copying: boolean;
  canAct: boolean;
  canUse: boolean;
  onRetry: () => void;
  onCopy: () => void;
  onUse: () => void;
  onOlder: () => void;
  onNewer: () => void;
}

function continuationLabel(view: HistoryView) {
  const { pending, failed, prompt, hasOlder, hasNewer } = view;
  if (pending) return undefined;
  if (failed === "observation" || failed === "validation") return "Retry";
  if (prompt) return undefined;
  if (failed) return "Retry";
  if (hasNewer) return "Look further forward";
  if (hasOlder) return "Look further back";
}

function ReaderControls({
  view,
  colors,
  copying,
  canAct,
  canUse,
  onRetry,
  onCopy,
  onUse,
  onOlder,
  onNewer,
}: ReaderControlsProps) {
  const { prompt, hasOlder, hasNewer, validating, failed, waiting } = view;
  const continuation = continuationLabel(view);
  const olderFailed = failed === "before" && hasOlder;
  const newerFailed = failed === "after";
  const canNavigate = Boolean(prompt) && !validating;
  let primary;
  if (continuation) {
    primary = <ReaderButton label={continuation} colors={colors} onPress={onRetry} />;
  } else if (prompt) {
    primary = (
      <ReaderButton
        label="Copy"
        colors={colors}
        onPress={onCopy}
        icon={canUse ? "Copy" : undefined}
        primary={!canUse}
        disabled={!canAct}
        loading={copying}
      />
    );
  }
  return (
    <View style={styles.footer}>
      <ReaderButton
        label={olderFailed ? "Retry older prompt" : "Older prompt"}
        icon={olderFailed ? "RefreshCw" : "ChevronLeft"}
        colors={colors}
        onPress={onOlder}
        disabled={!canNavigate || !hasOlder}
        loading={waiting === "before"}
      />
      {primary}
      {canUse && <ReaderButton label="Use prompt" colors={colors} onPress={onUse} primary />}
      <ReaderButton
        label={newerFailed ? "Retry newer prompt" : "Newer prompt"}
        icon={newerFailed ? "RefreshCw" : "ChevronRight"}
        colors={colors}
        onPress={onNewer}
        disabled={!canNavigate || (!hasNewer && !newerFailed)}
        loading={waiting === "after"}
      />
    </View>
  );
}

export default function contribute(client: PluginClientContext) {
  const cache = new Map<string, History>();
  const pills = new Map<string, () => void>();

  function getHistory(agentId: string) {
    const history =
      cache.get(agentId) ?? new History(agentId, client.paseo.agents.ref(agentId).timeline);
    cache.delete(agentId);
    cache.set(agentId, history);
    if (cache.size > cachedChats) {
      const oldest = cache.keys().next().value;
      if (oldest !== undefined) dropHistory(oldest);
    }
    return history;
  }

  function dropHistory(agentId: string) {
    cache.get(agentId)?.dispose();
    cache.delete(agentId);
  }

  return observeAgents(client.paseo, (agentId, workspaceId) => {
    pills.get(agentId)?.();
    pills.delete(agentId);
    dropHistory(agentId);
    if (!workspaceId) return;
    let active = true;
    let title = pillLabel;

    function Preview(props: PluginButtonContentProps) {
      if (
        !active ||
        props.context !== "agent" ||
        props.agentId !== agentId ||
        props.workspaceId !== workspaceId
      )
        return null;
      return <Reader {...props} />;
    }

    function Reader({ close, layout, theme: { colors } }: AgentContent) {
      const [history] = useState(() => getHistory(agentId));
      const mounted = useRef(false);
      useLayoutEffect(() => {
        mounted.current = true;
        return () => {
          mounted.current = false;
          if (active && title !== pillLabel) {
            title = pillLabel;
            pill.update({ title });
          }
        };
      }, []);
      const { height } = useWindowDimensions();
      const toast = useToast();
      const [copying, setCopying] = useState(false);
      const [composer] = useComposers({ agentId });
      const [focused] = useComposers({ focused: true });
      const view = useSyncExternalStore(history.observe, history.snapshot, history.snapshot);
      const { prompt, hasOlder, hasNewer, pending, validating, failed } = view;
      const scroll = useRef<NativeScrollView>(null);
      const readerHeight = Math.max(66, Math.min(154, Math.round(height * 0.2)));
      // Size the frame separately, then give Android's sheet scroller its measured viewport.
      const [viewportHeight, setViewportHeight] = useState(0);
      const measure = useCallback((event: LayoutChangeEvent) => {
        setViewportHeight(event.nativeEvent.layout.height);
      }, []);
      const onLayout = layout.compact && layout.platform === "android" ? measure : undefined;
      const readerStyle = useMemo(() => [styles.reader, { height: readerHeight }], [readerHeight]);
      const scrollStyle = useMemo(
        () => [styles.scroll, { maxHeight: viewportHeight || undefined }],
        [viewportHeight],
      );
      const promptStyle = useMemo(
        () => [styles.prompt, { color: colors.foreground }],
        [colors.foreground],
      );
      const noticeStyle = useMemo(
        () => [styles.notice, { color: colors.foregroundMuted }],
        [colors.foregroundMuted],
      );
      const emptyStyle = useMemo(
        () => [styles.emptyText, { color: colors.foregroundMuted }],
        [colors.foregroundMuted],
      );
      useLayoutEffect(() => {
        scroll.current?.scrollTo({ y: 0, animated: false });
      }, [prompt]);

      const canAct = prompt?.complete === true && !validating;
      const canUse = canAct && canUseComposer(layout.platform, composer, focused);
      // The title occupies a row on Android. Use that space for position and date.
      const heading = headingFor(view);
      useLayoutEffect(() => {
        if (active && title !== heading) {
          title = heading;
          pill.update({ title });
        }
      }, [heading]);

      const insertPrompt = useCallback(() => {
        if (!active || !mounted.current || !prompt || !history.canAct(prompt)) return;
        // A button rendered before a keystroke or tab switch can still receive a press.
        const [input] = client.composers({ agentId });
        const [current] = client.composers({ focused: true });
        if (!canUseComposer(layout.platform, input, current)) {
          toast.error("Your composer changed. Copy the prompt instead.");
          return;
        }
        input.insertText(prompt.text);
        close();
      }, [close, history, layout.platform, prompt, toast]);

      const copy = useCallback(async () => {
        if (!active || !mounted.current || !prompt || copying || !history.canAct(prompt)) return;
        setCopying(true);
        try {
          await copyText(prompt.text);
          toast.show("Prompt copied");
        } catch {
          toast.error("Couldn’t copy. Select the text to copy it manually.");
        } finally {
          setCopying(false);
        }
      }, [copying, history, prompt, toast]);

      const olderPrompt = useCallback(() => {
        history.move("before");
      }, [history]);

      const newerPrompt = useCallback(() => {
        if (hasNewer) history.move("after");
        else history.retry();
      }, [hasNewer, history]);

      let emptyMessage = "No sent prompts yet.";
      if (failed) emptyMessage = "Couldn’t load prompts.";
      else if (hasNewer) emptyMessage = "No prompts loaded yet.";
      else if (hasOlder) emptyMessage = "No prompts in the latest activity.";
      let content = <Text style={emptyStyle}>{emptyMessage}</Text>;
      if (pending) content = <ActivityIndicator color={colors.foregroundMuted} />;
      let body = <View style={styles.empty}>{content}</View>;
      if (prompt) {
        body = (
          <>
            {!prompt.complete && (
              <Text style={noticeStyle}>Only part of this sent prompt is available.</Text>
            )}
            <Text selectable={canAct} style={promptStyle}>
              {prompt.text}
            </Text>
          </>
        );
      }

      return (
        <View style={styles.sheet}>
          <View style={readerStyle} onLayout={onLayout}>
            <ScrollView
              ref={scroll}
              style={scrollStyle}
              contentContainerStyle={styles.scrollContent}
            >
              {body}
            </ScrollView>
          </View>
          <ReaderControls
            view={view}
            colors={colors}
            copying={copying}
            canAct={canAct}
            canUse={canUse}
            onRetry={history.retry}
            onCopy={copy}
            onUse={insertPrompt}
            onOlder={olderPrompt}
            onNewer={newerPrompt}
          />
        </View>
      );
    }

    const pill = client.addComposerPill({
      agentId,
      workspaceId,
      id: "history",
      button: {
        icon: "History",
        title,
        label: pillLabel,
        behavior: { kind: "popover", Content: Preview },
      },
    });
    pills.set(agentId, () => {
      active = false;
      pill.remove();
    });
  });
}
