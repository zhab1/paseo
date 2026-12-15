import {
  RewindNotAppliedError,
  type AgentSession,
  type ConversationRewindResult,
} from "../agent-sdk-types.js";

export type RewindMode = "conversation" | "files" | "both";

/** Thrown before the provider is called, so nothing changed. */
export class RewindCapabilityError extends RewindNotAppliedError {
  constructor(mode: RewindMode) {
    super(`Provider does not support rewinding ${mode}`);
    this.name = "RewindCapabilityError";
  }
}

export type RewindCapability = (input: {
  messageId: string;
}) => Promise<ConversationRewindResult | void>;

export function resolveRewindCapability(session: AgentSession, mode: RewindMode): RewindCapability {
  switch (mode) {
    case "conversation":
      if (!session.capabilities.supportsRewindConversation || !session.revertConversation) {
        throw new RewindCapabilityError(mode);
      }
      return session.revertConversation.bind(session);
    case "files":
      if (!session.capabilities.supportsRewindFiles || !session.revertFiles) {
        throw new RewindCapabilityError(mode);
      }
      return session.revertFiles.bind(session);
    case "both":
      if (!session.capabilities.supportsRewindBoth || !session.revertBoth) {
        throw new RewindCapabilityError(mode);
      }
      return session.revertBoth.bind(session);
  }
}

/**
 * The provider may or may not have rewound the conversation. The rewind stays open and prompts are
 * refused until reloading the agent lets its history settle the outcome.
 */
export class RewindOutcomeUnknownError extends Error {
  constructor(options?: { cause?: unknown }) {
    super(
      "Paseo could not confirm whether the conversation was rewound. Reload the agent to check, or fork the chat from an earlier message.",
      options,
    );
    this.name = "RewindOutcomeUnknownError";
  }
}
