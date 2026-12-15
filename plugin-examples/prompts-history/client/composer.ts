import type { PluginButtonContentProps, PluginComposer } from "@getpaseo/plugin/client";

type Platform = PluginButtonContentProps["layout"]["platform"];

export function canUseComposer(
  platform: Platform,
  composer: PluginComposer | undefined,
  focused: PluginComposer | undefined,
): composer is PluginComposer {
  // Web publishes editor changes after paint. Only native composers expose a
  // synchronous draft snapshot at the point where the insertion runs.
  return (
    (platform === "android" || platform === "ios") &&
    composer?.context === "agent" &&
    composer === focused &&
    composer.prompt === ""
  );
}
