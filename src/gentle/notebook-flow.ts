import type { NavigationResult } from "./browser.js";
import { isNotebookId, notebookLocation } from "./notebook-target.js";
import { answerLimit, inspectTurn, notebookUi, questionLimit, sourceLimit, validText, type NotebookPage } from "./notebook-ui.js";

export type FlowTiming = { timeoutMs: number; intervalMs: number };
type Failure = Exclude<NavigationResult["status"], "ok"> | "timeout" | "ui_unavailable" | "invalid_input";
type Pending = "not_attempted" | "unknown";
export type CreateResult =
  | { status: Failure; creation: Pending }
  | { status: "ok"; notebookId: string; source: "confirmed" | "not_requested" }
  | { status: Failure; notebookId: string; source: Pending };
export type AskResult =
  | { status: Failure | "not_created_here" | "pending_turn"; notebookId?: string; submission: Pending | "confirmed" }
  | { status: "refused"; notebookId: string; submission: "confirmed" }
  | { status: "ok"; notebookId: string; submission: "confirmed"; answer: string; truncated: boolean };

function targetFailure(url: string): Failure {
  return notebookLocation(url).kind === "sign_in" ? "user_action_required" : "untrusted_target";
}

export function notebookFlow(
  page: NotebookPage & { url(): string },
  openHome: () => Promise<NavigationResult>,
  { timeoutMs, intervalMs }: FlowTiming,
) {
  // Only the most recently confirmed notebook is a workflow target. Never
  // navigate to an ID supplied by a tool caller or infer ownership from the URL.
  let created: { id: string; href: string; pendingTurn: boolean } | undefined;

  function budget() {
    const expires = Date.now() + timeoutMs;
    const run = async <T>(request: () => Promise<T>): Promise<T> => {
      const remaining = expires - Date.now();
      if (remaining <= 0) throw new Error("deadline");
      let timer: ReturnType<typeof setTimeout> | undefined;
      try {
        return await Promise.race([request(), new Promise<never>((_, reject) => {
          timer = setTimeout(() => reject(new Error("deadline")), remaining);
        })]);
      } finally {
        clearTimeout(timer);
      }
    };
    const wait = () => run(() => new Promise<void>((resolve) => setTimeout(resolve, intervalMs)));
    const ui = (href: string, operation: Parameters<typeof notebookUi>[0]["operation"], text?: string) =>
      run(() => page.evaluate(notebookUi, { href, operation, text, expires }));
    return { run, wait, ui, expires };
  }

  async function create(sourceText?: string): Promise<CreateResult> {
    let creation: Pending = "not_attempted";
    let source: Pending = "not_attempted";
    let notebook: typeof created = undefined;
    const fail = (status: Failure): CreateResult => notebook ? { status, notebookId: notebook.id, source } : { status, creation };
    if (sourceText !== undefined && !validText(sourceText, sourceLimit)) return fail("invalid_input");
    const destination = await openHome();
    if (destination.status !== "ok") return fail(destination.status);
    const home = page.url();
    if (notebookLocation(home).kind !== "home") return fail(targetFailure(home));
    const { ui, wait, expires } = budget();
    try {
      let click;
      let waitingForControl = false;
      for (;;) {
        creation = "unknown";
        click = await ui(home, "create");
        if (click.attempted) break;
        creation = "not_attempted";
        const current = page.url();
        if (current !== home || click.href !== home) return fail(targetFailure(current !== home ? current : click.href));
        if (click.state !== "missing") return fail(click.state === "expired" && !waitingForControl ? "timeout" : "ui_unavailable");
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
      let href = click.href;
      while (href === home) {
        await wait();
        href = page.url();
      }
      const location = notebookLocation(href);
      if (location.kind !== "notebook" || page.url() !== href || location.id === created?.id ||
          click.knownIds.includes(location.id)) return fail(targetFailure(href));
      // New notebook creation is expected to open the source chooser. A URL
      // alone does not confirm creation: it could be a notebook already open.
      for (;;) {
        const view = await ui(href, "sources");
        if (view.state === "redirect" || page.url() !== href) return fail(targetFailure(page.url()));
        if (view.state === "ready" && view.dialogCount === 1 && view.sourceCount === 0 && view.chooser) break;
        await wait();
      }
      notebook = created = { href, id: location.id, pendingTurn: false };
      if (sourceText === undefined) return { status: "ok", notebookId: notebook.id, source: "not_requested" };
      const paste = await ui(href, "paste");
      if (page.url() !== href || paste.href !== href) return fail(targetFailure(page.url()));
      if (!paste.attempted) return fail(paste.state === "expired" ? "timeout" : "ui_unavailable");
      source = "unknown";
      const insert = await ui(href, "insert", sourceText);
      if (!insert.attempted) source = "not_attempted";
      if (page.url() !== href || insert.href !== href) return fail(targetFailure(page.url()));
      if (!insert.attempted) return fail(insert.state === "expired" ? "timeout" : "ui_unavailable");
      for (;;) {
        const current = await ui(href, "sources");
        if (current.href !== href || page.url() !== href) return fail(targetFailure(page.url()));
        if (current.state === "ready" && current.dialogCount === 0 && current.sourceCount === insert.sourceCount + 1) {
          return { status: "ok", notebookId: notebook.id, source: "confirmed" };
        }
        await wait();
      }
    } catch {
      const current = page.url();
      return fail(current === (notebook?.href ?? home) || (!notebook && notebookLocation(current).kind === "notebook") ? "timeout" : targetFailure(current));
    }
  }

  async function ask(id: string, question: string): Promise<AskResult> {
    const notAttempted = "not_attempted" as const;
    if (!isNotebookId(id) || !validText(question, questionLimit)) return { status: "invalid_input", submission: notAttempted };
    if (created?.id !== id) return { status: "not_created_here", submission: notAttempted };
    const notebook = created;
    const { href } = notebook;
    if (notebook.pendingTurn) return { status: "pending_turn", notebookId: id, submission: notAttempted };
    let submission: Pending | "confirmed" = notAttempted;
    const fail = (status: Failure): AskResult => ({ status, notebookId: id, submission });
    if (page.url() !== href) return { status: targetFailure(page.url()), submission };
    const { run, wait, ui, expires } = budget();
    let state: Awaited<ReturnType<typeof page.evaluateHandle<ReturnType<typeof notebookUi>, Parameters<typeof notebookUi>[0]>>> | undefined;
    try {
      const dismiss = await ui(href, "dismiss");
      if (dismiss.href !== href || page.url() !== href) return fail(targetFailure(page.url()));
      if (dismiss.state !== "ready") return fail(dismiss.state === "expired" ? "timeout" : "ui_unavailable");
      submission = "unknown";
      notebook.pendingTurn = true;
      state = await run(() => page.evaluateHandle(notebookUi, { href, operation: "send" as const, text: question, expires }));
      const send = await run(() => state!.evaluate(({ attempted, href, state }) => ({ attempted, href, state })));
      if (!send.attempted) {
        submission = notAttempted;
        notebook.pendingTurn = false;
      }
      if (send.href !== href || page.url() !== href) return fail(targetFailure(page.url()));
      if (!send.attempted) return fail(send.state === "expired" ? "timeout" : "ui_unavailable");
      for (;;) {
        const turn = await run(() => state!.evaluate(inspectTurn, { href, question, limit: answerLimit }));
        if (turn.href !== href || page.url() !== href) return fail(targetFailure(page.url()));
        if (turn.matched) submission = "confirmed";
        if (turn.refused) {
          notebook.pendingTurn = false;
          return { status: "refused", notebookId: id, submission: "confirmed" };
        }
        if (turn.answer) {
          notebook.pendingTurn = false;
          return { status: "ok", notebookId: id, submission: "confirmed", answer: turn.answer, truncated: turn.truncated };
        }
        await wait();
      }
    } catch {
      return fail(page.url() === href ? "timeout" : targetFailure(page.url()));
    } finally {
      void state?.dispose().catch(() => {});
    }
  }

  return { create, ask };
}
