import type { Page } from "playwright-core";
import type { NavigationResult } from "./browser.js";
import {
  ADD_SOURCE_SUFFIX,
  isNotebookId,
  NOTEBOOK_HOME,
  notebookLocation,
} from "./notebook-target.js";
import {
  answerLimit,
  inspectTurn,
  notebookUi,
  questionLimit,
  sourceLimit,
  validText,
  type NotebookPage,
} from "./notebook-ui.js";

export type FlowTiming = {
  timeoutMs: number;
  intervalMs: number;
  createTimeoutMs?: number;
  chooserWaitMs?: number;
};
type Failure =
  Exclude<NavigationResult["status"], "ok"> | "timeout" | "ui_unavailable" | "invalid_input";
type Pending = "not_attempted" | "unknown";
export type CreateResult =
  | { status: Failure; creation: Pending }
  | { status: "ok"; notebookId: string; source: "confirmed" | "not_requested" }
  | { status: Failure; notebookId: string; source: Pending };
export type AskResult =
  | {
      status: Failure | "not_created_here" | "pending_turn";
      notebookId?: string;
      submission: Pending | "confirmed";
    }
  | { status: "refused"; notebookId: string; submission: "confirmed" }
  | {
      status: "ok";
      notebookId: string;
      submission: "confirmed";
      answer: string;
      truncated: boolean;
    };

function targetFailure(url: string): Failure {
  return notebookLocation(url).kind === "sign_in" ? "user_action_required" : "untrusted_target";
}

function notebookTarget(href: string) {
  const alternateHref = href + ADD_SOURCE_SUFFIX;
  return { href, alternateHref, matches: (url: string) => url === href || url === alternateHref };
}

export function notebookFlow(
  page: NotebookPage & Pick<Page, "url" | "goto">,
  openHome: () => Promise<NavigationResult>,
  { timeoutMs, intervalMs, createTimeoutMs = timeoutMs, chooserWaitMs = 5_000 }: FlowTiming
) {
  // Only the most recently confirmed notebook is a workflow target. Never
  // navigate to an ID supplied by a tool caller or infer ownership from the URL.
  let created: { id: string; href: string; pendingTurn: boolean } | undefined;
  const seenCreateIds = new Set<string>();

  function redirected(
    target: ReturnType<typeof notebookTarget>,
    observedHref: string
  ): Failure | undefined {
    if (!target.matches(observedHref)) return targetFailure(observedHref);
    const current = page.url();
    if (!target.matches(current)) return targetFailure(current);
  }

  function budget(duration = timeoutMs) {
    const expires = Date.now() + duration;
    const run = async <T>(request: () => Promise<T>): Promise<T> => {
      const remaining = expires - Date.now();
      if (remaining <= 0) throw new Error("deadline");
      let timer: ReturnType<typeof setTimeout> | undefined;
      try {
        return await Promise.race([
          request(),
          new Promise<never>((_, reject) => {
            timer = setTimeout(() => reject(new Error("deadline")), remaining);
          }),
        ]);
      } finally {
        clearTimeout(timer);
      }
    };
    const wait = () => run(() => new Promise<void>((resolve) => setTimeout(resolve, intervalMs)));
    const ui = (
      { href, alternateHref }: { href: string; alternateHref?: string },
      operation: Parameters<typeof notebookUi>[0]["operation"],
      text?: string
    ) =>
      run(() =>
        page.evaluate(notebookUi, {
          href,
          alternateHref,
          addSourceSuffix: ADD_SOURCE_SUFFIX,
          operation,
          text,
          expires,
        })
      );
    return { run, wait, ui, expires };
  }

  async function create(sourceText?: string): Promise<CreateResult> {
    let creation: Pending = "not_attempted";
    let source: Pending = "not_attempted";
    let notebook: typeof created = undefined;
    const fail = (status: Failure): CreateResult =>
      notebook ? { status, notebookId: notebook.id, source } : { status, creation };
    if (sourceText !== undefined && !validText(sourceText, sourceLimit))
      return fail("invalid_input");
    const destination = await openHome();
    if (destination.status !== "ok") return fail(destination.status);
    const home = page.url();
    if (notebookLocation(home).kind !== "home") return fail(targetFailure(home));
    const { run, ui, wait, expires } = budget(createTimeoutMs);
    const awaitingNotebook = (href: string) =>
      href === home || href === `${NOTEBOOK_HOME}notebook/creating`;
    let clicked = false;
    let target: ReturnType<typeof notebookTarget> | undefined;
    try {
      let click;
      let waitingForControl = false;
      for (;;) {
        creation = "unknown";
        click = await ui({ href: home }, "create");
        if (click.attempted) break;
        creation = "not_attempted";
        const current = page.url();
        if (current !== home || click.href !== home)
          return fail(targetFailure(current !== home ? current : click.href));
        if (click.state !== "missing")
          return fail(
            click.state === "expired" && !waitingForControl ? "timeout" : "ui_unavailable"
          );
        waitingForControl = true;
        // Only an empty, unchanged dashboard may still be loading. A click
        // or a blocked/ambiguous control ends polling immediately.
        try {
          await wait();
        } catch {
          const current = page.url();
          return fail(current === home ? "ui_unavailable" : targetFailure(current));
        }
        const afterWait = page.url();
        if (afterWait !== home) return fail(targetFailure(afterWait));
        if (Date.now() >= expires) return fail("ui_unavailable");
      }
      clicked = true;
      let href = click.href;
      while (awaitingNotebook(href)) {
        await wait();
        href = page.url();
      }
      const location = notebookLocation(href);
      if (
        location.kind !== "notebook" ||
        seenCreateIds.has(location.id) ||
        click.knownIds.includes(location.id)
      )
        return fail(targetFailure(href));
      target = notebookTarget(location.href);
      if (!target.matches(page.url())) return fail(targetFailure(page.url()));
      seenCreateIds.add(location.id);
      const candidate = { href: location.href, id: location.id, pendingTurn: false };
      const { href: plainHref, alternateHref } = target;
      let emptySince: number | undefined;
      // A URL alone does not authorize ask; still require the empty chooser.
      for (;;) {
        const view = await ui(target, "sources");
        const failure = redirected(target, view.href);
        if (failure) return fail(failure);
        if (
          view.state === "ready" &&
          view.dialogCount === 1 &&
          view.sourceCount === 0 &&
          view.chooser
        )
          break;
        if (
          !notebook &&
          view.state === "ready" &&
          view.href === plainHref &&
          page.url() === plainHref &&
          view.dialogCount === 0 &&
          view.sourceCount === 0
        ) {
          const now = Date.now();
          emptySince ??= now;
          if (now - emptySince >= chooserWaitMs && now < expires) {
            // Keep the ID for partial results, but don't grant ask access yet.
            notebook = candidate;
            let failed = false;
            try {
              await run(() =>
                page.goto(alternateHref, { waitUntil: "domcontentloaded", timeout: expires - now })
              );
            } catch {
              failed = true;
            }
            if (!target.matches(page.url())) return fail("untrusted_target");
            if (failed) return fail("timeout");
          }
        } else {
          emptySince = undefined;
        }
        await wait();
      }
      notebook = created = candidate;
      if (sourceText === undefined)
        return { status: "ok", notebookId: notebook.id, source: "not_requested" };
      const paste = await ui(target, "paste");
      const pasteFailure = redirected(target, paste.href);
      if (pasteFailure) return fail(pasteFailure);
      if (!paste.attempted) return fail(paste.state === "expired" ? "timeout" : "ui_unavailable");
      let insert;
      for (;;) {
        source = "unknown";
        insert = await ui(target, "insert", sourceText);
        if (!insert.attempted) source = "not_attempted";
        const insertFailure = redirected(target, insert.href);
        if (insertFailure) return fail(insertFailure);
        if (insert.attempted) break;
        if (insert.state !== "missing")
          return fail(insert.state === "expired" ? "timeout" : "ui_unavailable");
        await wait();
        if (Date.now() >= expires) return fail("timeout");
      }
      for (;;) {
        const current = await ui(target, "sources");
        const failure = redirected(target, current.href);
        if (failure) return fail(failure);
        if (
          current.state === "ready" &&
          current.dialogCount === 0 &&
          current.sourceReady &&
          current.sourceCount === insert.sourceCount + 1
        ) {
          return { status: "ok", notebookId: notebook.id, source: "confirmed" };
        }
        await wait();
      }
    } catch {
      const current = page.url();
      return fail(
        (
          target
            ? target.matches(current)
            : current === home ||
              (clicked && awaitingNotebook(current)) ||
              notebookLocation(current).kind === "notebook"
        )
          ? "timeout"
          : targetFailure(current)
      );
    }
  }

  async function ask(id: string, question: string): Promise<AskResult> {
    const notAttempted = "not_attempted" as const;
    if (!isNotebookId(id) || !validText(question, questionLimit))
      return { status: "invalid_input", submission: notAttempted };
    if (created?.id !== id) return { status: "not_created_here", submission: notAttempted };
    const notebook = created;
    const target = notebookTarget(notebook.href);
    const { href, alternateHref } = target;
    if (notebook.pendingTurn)
      return { status: "pending_turn", notebookId: id, submission: notAttempted };
    let submission: Pending | "confirmed" = notAttempted;
    const fail = (status: Failure): AskResult => ({ status, notebookId: id, submission });
    if (!target.matches(page.url())) return { status: targetFailure(page.url()), submission };
    const { run, wait, ui, expires } = budget();
    let state:
      | Awaited<
          ReturnType<
            typeof page.evaluateHandle<
              Awaited<ReturnType<typeof notebookUi>>,
              Parameters<typeof notebookUi>[0]
            >
          >
        >
      | undefined;
    try {
      const dismiss = await ui(target, "dismiss");
      const dismissFailure = redirected(target, dismiss.href);
      if (dismissFailure) return fail(dismissFailure);
      if (dismiss.state !== "ready")
        return fail(dismiss.state === "expired" ? "timeout" : "ui_unavailable");
      submission = "unknown";
      notebook.pendingTurn = true;
      state = await run(() =>
        page.evaluateHandle(notebookUi, {
          href,
          alternateHref,
          addSourceSuffix: ADD_SOURCE_SUFFIX,
          operation: "send" as const,
          text: question,
          expires,
        })
      );
      const send = await run(() =>
        state!.evaluate(({ attempted, href, state }) => ({ attempted, href, state }))
      );
      if (!send.attempted) {
        submission = notAttempted;
        notebook.pendingTurn = false;
      }
      const sendFailure = redirected(target, send.href);
      if (sendFailure) return fail(sendFailure);
      if (!send.attempted) return fail(send.state === "expired" ? "timeout" : "ui_unavailable");
      for (;;) {
        const turn = await run(() =>
          state!.evaluate(inspectTurn, { href, alternateHref, question, limit: answerLimit })
        );
        const failure = redirected(target, turn.href);
        if (failure) return fail(failure);
        if (turn.matched) submission = "confirmed";
        if (turn.refused) {
          notebook.pendingTurn = false;
          return { status: "refused", notebookId: id, submission: "confirmed" };
        }
        if (turn.answer) {
          notebook.pendingTurn = false;
          return {
            status: "ok",
            notebookId: id,
            submission: "confirmed",
            answer: turn.answer,
            truncated: turn.truncated,
          };
        }
        await wait();
      }
    } catch {
      return fail(target.matches(page.url()) ? "timeout" : targetFailure(page.url()));
    } finally {
      void state?.dispose().catch(() => {});
    }
  }

  return { create, ask };
}
