// Standard Pi coding agent extension entry point for pi-factory.
// Discovered via package.json `"pi": { "extensions": ["./dist/src/extension/index.js"] }`.
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { defaultDataDir, type EnsureDaemonOptions } from "../daemon/index.js";
import { PI_FACTORY_TOKEN_ENV } from "../engine/engine.js";
import { OPERATIONS } from "../operations/index.js";
import type { Role } from "../operations/registry.js";
import { registerDaemonFactoryExtension } from "./daemon-transport.js";
import type { FactoryExtensionOptions } from "./pi-extension.js";
import { requiresThreadCredential, type SessionRole } from "./sandbox.js";

export {
  formatRelativeTime,
  openFactoryDashboard,
  openNewTaskPrompt,
  openNewTicketPrompt,
  resolveDashboardLayout,
  type DashboardAction,
  type DashboardLayout,
  type DashboardLayoutMode,
  type DashboardOptions,
  type DashboardPane,
  type DashboardTab,
} from "./dashboard.js";
export { registerDaemonFactoryExtension } from "./daemon-transport.js";
export {
  registerFactoryExtension,
  type FactoryExtensionHandle,
  type FactoryExtensionOptions,
  type PiExtensionApi,
} from "./pi-extension.js";
export {
  evaluateToolCall,
  evaluateToolCallAsync,
  matchProtectedPath,
  normalizePiToolPath,
  requiresThreadCredential,
  resolvePiReadPathCandidates,
  registerToolCallSandbox,
  resolveSandboxPolicy,
  type LiveOwnershipSnapshot,
  type SandboxOptions,
  type SandboxPolicy,
  type SessionRole,
} from "./sandbox.js";
export {
  formatCompactToolSummary,
  LiveThreadConsole,
  ThreadComposer,
  type ComposerInputResult,
  type LiveThreadConsoleAction,
  type LiveThreadConsoleRenderOptions,
} from "./thread-console.js";
export {
  applyThreadUpdate,
  openTaskThreadViewer,
  openThreadViewer,
  resolveThreadSendRoute,
  type ThreadSendRoute,
  type ThreadViewerDataSource,
  type ThreadViewerOptions,
  type ThreadViewerSubscribeOptions,
  type ThreadViewerSubscriptionFailed,
  type ThreadViewerSubscriptionResult,
} from "./thread-viewer.js";
export {
  clearFactoryStatus,
  FACTORY_STATUS_KEY,
  filterTasks,
  formatStatusFooter,
  openCardAnswerModal,
  openSwapThreadPicker,
  openTaskBoardOverlay,
  updateFactoryStatus,
  type FactoryDataSource,
  type TaskBoardAction,
  type TaskBoardOptions,
} from "./tui.js";
export {
  defaultUiState,
  FACTORY_UI_STATE_ENTRY_TYPE,
  FACTORY_WATCH_MESSAGE_TYPE,
  formatOpenCardNotice,
  formatWatchEventNotice,
  parseCardOptions,
  readActiveBranchEntries,
  restoreUiState,
  WatchDeliveryController,
  type CardOptionItem,
  type FactoryUiState,
  type TaskBoardFilter,
  type WatchDeliveryOptions,
  type WatchNoticeDetails,
} from "./watch.js";

/**
 * Default Pi extension factory.
 * Registers Factory tools for the active role and `/factory` commands from the single operations registry,
 * wires in-harness `tool_call` sandboxing, subscribes to live daemon events for watch delivery via
 * `pi.sendMessage()`, persists UI state via `pi.appendEntry()`, and provides interactive `pi-tui` views.
 *
 * Restricted sessions (`PI_FACTORY_ROLE=worker` or `reviewer`) require a vouched thread bearer token
 * (`PI_FACTORY_TOKEN`) and never fall back to the local human daemon credential (`factoryd.token`).
 */
export default function piFactoryExtension(pi: ExtensionAPI): void {
  const dataDir = process.env.PI_FACTORY_DATA_DIR?.trim() || defaultDataDir();
  const socketPath = process.env.PI_FACTORY_SOCKET?.trim() || undefined;
  const triggerTurn = process.env.PI_FACTORY_WATCH_TRIGGER_TURN === "1" || process.env.PI_FACTORY_WATCH_TRIGGER_TURN === "true";

  const rawRole = process.env.PI_FACTORY_ROLE?.trim();
  const sessionRole: SessionRole =
    rawRole === "worker" || rawRole === "reviewer" || rawRole === "delegate" || rawRole === "human" ? rawRole : "human";
  const requiresThreadIdentity = requiresThreadCredential(sessionRole);
  const threadToken = process.env[PI_FACTORY_TOKEN_ENV]?.trim() || undefined;
  const toolRole: Role = sessionRole === "worker" || sessionRole === "reviewer" ? sessionRole : "any";

  const daemonOptions: EnsureDaemonOptions = {
    dataDir,
    ...(socketPath === undefined ? {} : { socketPath }),
    // Worker, reviewer, and delegate sessions must present a vouched thread token and never fall back to factoryd.token.
    ...(requiresThreadIdentity ? { token: threadToken ?? null } : {}),
  };

  const extensionOptions: FactoryExtensionOptions = {
    role: toolRole,
    sandbox: {
      policy: {
        role: sessionRole,
        vouched: !requiresThreadIdentity,
        protectedDirs: [dataDir],
      },
    },
    watch: {
      triggerTurn,
    },
  };

  registerDaemonFactoryExtension(pi, OPERATIONS, daemonOptions, extensionOptions);
}
