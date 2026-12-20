import * as protocol from "@microsoft/agent-host-protocol";

// The SDK exports runtime values but declares ambient const enums under verbatimModuleSyntax.
export const {
  ActionType,
  ChatInteractivity,
  ChatMoveDestinationKind,
  PendingMessageKind,
  ChatInputAnswerState,
  ChatInputAnswerValueKind,
  ChatInputResponseKind,
  ChatInputQuestionKind,
  ContentEncoding,
  MessageAttachmentKind,
  ResourceWriteMode,
  SessionStatus,
  ToolCallConfirmationReason,
  ToolCallContributorKind,
  ToolCallCancellationReason,
  ResponsePartKind,
  ResourceType,
  SessionLifecycle,
  SessionInputRequestKind,
  ToolCallStatus,
  ToolResultContentType,
  ReconnectResultType,
} = protocol;
