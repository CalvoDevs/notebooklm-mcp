import type { Page } from "playwright-core";

export type NotebookPage = Pick<Page, "evaluate" | "evaluateHandle">;
export const answerLimit = 12_000;
export const questionLimit = 4_000;
export const sourceLimit = 20_000;

export function validText(value: unknown, limit: number): value is string {
  return typeof value === "string" && value.length <= limit && value.trim().length > 0;
}

type Operation = "create" | "paste" | "insert" | "dismiss" | "send" | "sources";

// Runs in the top-level document. Resolve unique controls and check the exact URL
// in the same browser task as the action. Never retry a click or use fallbacks.
export function notebookUi({ href, operation, text, expires }: {
  href: string; operation: Operation; text?: string; expires: number;
}) {
  const result = (state: "ready" | "missing" | "redirect" | "expired", attempted = false) => ({
    state, attempted, href: location.href, sourceCount: 0, dialogCount: 0, chooser: false,
    prior: [] as Element[], priorTexts: [] as string[], knownIds: [] as string[],
  });
  const allowed = () => location.href === href && Date.now() < expires;
  if (!allowed()) return result(location.href !== href ? "redirect" : "expired");

  const visible = (el: Element) => el.getClientRects().length !== 0 &&
    !el.closest('[hidden], [inert], [aria-hidden="true"]') && getComputedStyle(el).visibility === "visible";
  const query = (root: Document | Element, selector: string) => [...root.querySelectorAll(selector)].filter(visible);
  const one = (nodes: Element[]) => nodes.length === 1 ? nodes[0] : undefined;
  const named = (root: Document | Element, name: string, selector = "button") => one(query(root, selector)
    .filter((button) => (button.getAttribute("aria-label") ?? (button as HTMLElement).innerText).trim().replace(/\s+/gu, " ") === name)) as HTMLButtonElement | undefined;
  const enabled = (node: Element) => !node.matches(':disabled, [aria-disabled="true"]');
  const dialogs = query(document, '[role="dialog"]');
  const dialog = one(dialogs);
  const sources = query(document, ".single-source-container");
  if (operation === "sources") return {
    ...result("ready"), sourceCount: sources.length, dialogCount: dialogs.length,
    chooser: !!dialog && !!named(dialog, "Copied text"),
  };
  if (operation === "dismiss" && dialogs.length === 0) return result("ready");

  let button: HTMLButtonElement | undefined;
  let input: Element | undefined;
  const prior = operation === "send" ? query(document, ".from-user-container, .to-user-container") : [];
  const priorTexts = prior.map((node) => (node as HTMLElement).innerText);
  const knownIds = operation === "create" ? [...document.querySelectorAll<HTMLAnchorElement>("a[href]")]
    .map((link) => /^https:\/\/notebook(?:lm)?\.google\.com\/notebook\/([0-9a-f-]{36})$/u.exec(link.href)?.[1])
    .filter((id): id is string => id !== undefined) : [];
  if (operation === "create" && dialogs.length === 0) button = named(document, "Create new notebook");
  if (operation === "paste" && dialog && sources.length === 0) button = named(dialog, "Copied text");
  if (operation === "insert" && dialog && sources.length === 0) {
    button = named(dialog, "Insert");
    input = one(query(dialog, "textarea"));
  }
  if (operation === "dismiss" && dialog && named(dialog, "Copied text")) button = named(dialog, "Close");
  if (operation === "send" && dialogs.length === 0) {
    button = named(document, "Send", "button.submit-button");
    input = one(query(document, "textarea.query-box-input"));
  }
  if (!button) return result("missing");
  if (text !== undefined) {
    if (!(input instanceof HTMLTextAreaElement) || !enabled(input) || input.readOnly || input.value !== "") return result("missing");
    const setValue = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")?.set;
    if (!setValue) return result("missing");
    if (!allowed()) return result(location.href !== href ? "redirect" : "expired");
    setValue.call(input, text);
    input.dispatchEvent(new Event("input", { bubbles: true }));
    // An input handler may move the page, replace the controls, or leave submit disabled.
    const currentDialogs = query(document, '[role="dialog"]');
    const current = operation === "send" && currentDialogs.length === 0
      ? named(document, "Send", "button.submit-button")
      : operation === "insert" && dialog && one(currentDialogs) === dialog &&
        query(document, ".single-source-container").length === 0 && named(dialog, "Insert");
    const field = operation === "send" ? one(query(document, "textarea.query-box-input")) : dialog && one(query(dialog, "textarea"));
    if (location.href !== href) return result("redirect");
    if (current !== button || field !== input || input.value !== text) return result("missing");
    if (operation === "send") {
      const currentTurns = query(document, ".from-user-container, .to-user-container");
      if (currentTurns.length !== prior.length || prior.some((node, index) =>
        currentTurns[index] !== node || (node as HTMLElement).innerText !== priorTexts[index])) return result("missing");
    }
  }
  if (!enabled(button)) return result("missing");
  if (!allowed()) return result(location.href !== href ? "redirect" : "expired");
  button.click();
  return { ...result("ready", true), prior, priorTexts, knownIds, sourceCount: sources.length };
}

// The handle retains the pre-click DOM node identities in the same document.
// A rerender that replaces history is inconclusive, even if all texts match.
export function inspectTurn(state: ReturnType<typeof notebookUi>, { href, question, limit }: {
  href: string; question: string; limit: number;
}) {
  const result = (matched: boolean, answer = "", truncated = false, refused = false) => ({
    href: location.href, matched, answer, truncated, refused,
  });
  if (location.href !== href) return result(false);
  const visible = (el: Element) => el.getClientRects().length !== 0 &&
    !el.closest('[hidden], [inert], [aria-hidden="true"]') && getComputedStyle(el).visibility === "visible";
  const turns = [...document.querySelectorAll(".from-user-container, .to-user-container")].filter(visible);
  if (!state.prior.every((node, i) => node === turns[i] && (node as HTMLElement).innerText === state.priorTexts[i])) {
    return result(false);
  }
  const [user, response, extra] = turns.slice(state.prior.length);
  const normalize = (text: string) => text.trim().replace(/\s+/gu, " ");
  if (extra || !user?.matches(".from-user-container") ||
      normalize((user as HTMLElement).innerText) !== normalize(question)) return result(false);
  if (!response?.matches(".to-user-container") || response.closest('[aria-busy="true"]')) return result(true);
  const complete = [...response.querySelectorAll("button")].filter((button) => visible(button) &&
    !button.matches(':disabled, [aria-disabled="true"]') &&
    (button.getAttribute("aria-label") ?? button.innerText).trim() === "Save to note");
  const texts = [...response.querySelectorAll<HTMLElement>(".message-text-content")].filter(visible);
  if (texts.length !== 1) return result(true);
  const text = texts[0].innerText.trim();
  if (!text || normalize(text) === normalize(question) || /^(thinking|generating|loading)\s*(?:\.{3}|…)?$/iu.test(text) ||
      state.priorTexts.some((prior) => normalize(prior) === normalize(text))) return result(true);
  if (text === "The system was unable to answer." || /^NotebookLM can[’']t answer this question\.?$/u.test(text)) {
    return result(true, "", false, true);
  }
  if (complete.length !== 1) return result(true);
  // Keep a surrogate pair intact at the output boundary.
  return result(true, text.slice(0, limit).replace(/[\uD800-\uDBFF]$/u, ""), text.length > limit);
}
