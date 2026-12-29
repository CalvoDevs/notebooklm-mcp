import { isAbsolute } from "node:path";
import { chromium, type BrowserContext, type LaunchOptions, type Page } from "playwright-core";
import { prepareBrowserProfile } from "./browser-profile.js";
import {
  notebookFlow,
  type AskResult,
  type CreateResult,
  type FlowTiming,
} from "./notebook-flow.js";
import { isNotebookId, NOTEBOOK_HOME, notebookLocation } from "./notebook-target.js";
import type { NotebookPage } from "./notebook-ui.js";

const timeout = 15_000;

export interface GentleBrowserConfig {
  /** Trusted operator configuration only, never a tool argument. */
  profileRoot: string;
  executablePath: string;
}

export type NavigationResult = {
  status: "ok" | "user_action_required" | "untrusted_target" | "navigation_failed" | "busy";
};

export interface GentleBrowser {
  openHome(): Promise<NavigationResult>;
  openNotebook(id: string): Promise<NavigationResult>;
  createNotebook(sourceText?: string): Promise<CreateResult>;
  askNotebook(id: string, question: string): Promise<AskResult>;
  close(): Promise<void>;
}

type NavigationPage = Pick<Page, "url" | "goto"> & NotebookPage;
type NavigationContext = Pick<BrowserContext, "close"> & {
  pages(): NavigationPage[];
  newPage(): Promise<NavigationPage>;
};
type Launch = (profile: string, options: LaunchOptions) => Promise<NavigationContext>;

function browserError(code: string, message: string): Error {
  return Object.assign(new Error(message), { code });
}

/** Explicit opt-in; startup and readiness never call this function. */
export async function launchGentleBrowser(
  config: GentleBrowserConfig,
  launch: Launch = (profile, options) => chromium.launchPersistentContext(profile, options),
  timing: FlowTiming = { timeoutMs: 45_000, createTimeoutMs: 90_000, intervalMs: 250 }
): Promise<GentleBrowser> {
  if (!isAbsolute(config.executablePath)) {
    throw browserError(
      "launch_failed",
      "Set an absolute path to a sandbox-capable Chromium executable."
    );
  }

  let profile: string;
  try {
    profile = await prepareBrowserProfile(config.profileRoot);
  } catch {
    throw browserError(
      "profile_unavailable",
      "Use a new or previously provisioned dedicated browser directory."
    );
  }

  let context: NavigationContext | undefined;
  let page: NavigationPage;
  try {
    context = await launch(profile, {
      executablePath: config.executablePath,
      headless: false,
      chromiumSandbox: true, // Playwright otherwise adds --no-sandbox.
      timeout,
    });
    const pages = context.pages();
    if (pages.length > 1) throw new Error("Unexpected pre-existing tabs");
    page = pages[0] ?? (await context.newPage());
  } catch {
    await context?.close().catch(() => {});
    throw browserError("launch_failed", "Could not launch the dedicated sandboxed browser.");
  }

  const activeContext = context;
  let busy = false;
  let closing: Promise<void> | undefined;

  async function exclusive<T>(
    failure: (status: "navigation_failed" | "busy") => T,
    action: () => Promise<T>
  ): Promise<T> {
    if (closing) return failure("navigation_failed");
    if (busy) return failure("busy");
    busy = true;
    try {
      return await action();
    } finally {
      busy = false;
    }
  }

  async function navigate(id?: string): Promise<NavigationResult> {
    const startingUrl = page.url();
    const before = notebookLocation(startingUrl);
    if (before.kind === "sign_in") return { status: "user_action_required" };
    // The add-source variant is for the created notebook flow, not navigation.
    if (
      before.kind === "untrusted" ||
      (before.kind === "notebook" && before.href !== startingUrl)
    ) {
      return { status: "untrusted_target" };
    }

    let failed = false;
    try {
      const url = id === undefined ? NOTEBOOK_HOME : `${NOTEBOOK_HOME}notebook/${id}`;
      await page.goto(url, { waitUntil: "domcontentloaded", timeout });
    } catch {
      failed = true;
    }
    const destination = page.url();
    const after = notebookLocation(destination);
    if (after.kind === "sign_in") return { status: "user_action_required" };
    if (
      after.kind === "untrusted" ||
      (after.kind === "notebook" && (after.id !== id || after.href !== destination))
    ) {
      return { status: "untrusted_target" };
    }
    if (failed || closing) return { status: "navigation_failed" };
    const atDestination = id === undefined ? after.kind === "home" : after.kind === "notebook";
    return { status: atDestination ? "ok" : "untrusted_target" };
  }

  const flow = notebookFlow(page, () => navigate(), timing);
  const navFailure = (status: "navigation_failed" | "busy"): NavigationResult => ({ status });
  return {
    openHome: () => exclusive(navFailure, () => navigate()),
    openNotebook: (id) =>
      isNotebookId(id)
        ? exclusive(navFailure, () => navigate(id))
        : Promise.resolve({ status: "untrusted_target" }),
    createNotebook: (sourceText) =>
      exclusive<CreateResult>(
        (status) => ({ status, creation: "not_attempted" }),
        () => flow.create(sourceText)
      ),
    askNotebook: (id, question) =>
      exclusive<AskResult>(
        (status) => ({ status, submission: "not_attempted" }),
        () => flow.ask(id, question)
      ),
    close: () =>
      (closing ??= activeContext.close().catch(() => {
        throw browserError("close_failed", "Could not close the dedicated browser.");
      })),
  };
}
