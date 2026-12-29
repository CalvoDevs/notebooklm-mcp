import type { Page } from "playwright-core";

export type NotebookPage = Pick<Page, "evaluate" | "evaluateHandle">;
export const answerLimit = 12_000;
export const questionLimit = 4_000;
export const sourceLimit = 20_000;

export function validText(value: unknown, limit: number): value is string {
  return typeof value === "string" && value.length <= limit && value.trim().length > 0;
}

type Operation = "create" | "paste" | "insert" | "dismiss" | "send" | "sources";

// Runs in the top-level document. Revalidate unique controls and the exact URL
// in the same browser task as the click. Never retry a click or use fallbacks.
export async function notebookUi({
  href,
  alternateHref,
  addSourceSuffix,
  operation,
  text,
  expires,
}: {
  href: string;
  alternateHref?: string;
  addSourceSuffix: string;
  operation: Operation;
  text?: string;
  expires: number;
}) {
  const result = (
    state: "ready" | "missing" | "unavailable" | "redirect" | "expired",
    attempted = false
  ) => ({
    state,
    attempted,
    href: location.href,
    sourceCount: 0,
    sourceReady: false,
    dialogCount: 0,
    chooser: false,
    prior: [] as Element[],
    priorTexts: [] as string[],
    knownIds: [] as string[],
  });
  const atTarget = () => location.href === href || location.href === alternateHref;
  const allowed = () => atTarget() && Date.now() < expires;
  if (!allowed()) return result(atTarget() ? "expired" : "redirect");

  const visible = (el: Element) =>
    el.getClientRects().length !== 0 &&
    !el.closest('[hidden], [inert], [aria-hidden="true"]') &&
    getComputedStyle(el).visibility === "visible";
  const query = (root: Document | Element, selector: string) =>
    [...root.querySelectorAll(selector)].filter(visible);
  const one = (nodes: Element[]) => (nodes.length === 1 ? nodes[0] : undefined);
  // Material icon ligatures are text nodes, but not part of the button label.
  const labelText = (node: Node): string => {
    if (node.nodeType === 3) return node.textContent ?? "";
    if (node.nodeType !== 1) return "";
    const el = node as Element;
    if (
      el.matches(
        'mat-icon, .material-icons, [class*="material-symbols"], [aria-hidden="true"], [hidden], [inert]'
      )
    )
      return "";
    const style = getComputedStyle(el);
    if (style.display === "none" || style.visibility !== "visible") return "";
    return [...node.childNodes].map(labelText).join("");
  };
  const matchingButtons = (root: Document | Element, names: string[]) =>
    query(root, "button").filter((button) =>
      names.includes(
        (button.getAttribute("aria-label") ?? labelText(button)).trim().replace(/\s+/gu, " ")
      )
    ) as HTMLButtonElement[];
  const named = (root: Document | Element, names: string[]) =>
    one(matchingButtons(root, names)) as HTMLButtonElement | undefined;
  const copied = ["Copied text", "Texto copiado"];
  const insert = ["Insert", "Insertar"];
  const chatInput = () => one(query(document, "textarea.query-box-input"));
  const chatForm = (field: Element | undefined) => {
    const form = field?.closest("form");
    return field instanceof HTMLTextAreaElement && field.form === form ? form : undefined;
  };
  const chatSend = (form: Element) =>
    one(
      query(form, "button").filter((el) => {
        const button = el as HTMLButtonElement;
        const label = button.getAttribute("aria-label");
        return button.form === form && (label === "Send" || label === "Enviar");
      })
    ) as HTMLButtonElement | undefined;
  const enabled = (node: Element) => !node.matches(':disabled, [aria-disabled="true"]');
  const dialogs = query(document, '[role="dialog"]');
  const dialog = one(dialogs);
  const sources = query(document, ".single-source-container");
  if (operation === "sources") {
    // Insert starts with zero sources, so the only row must be the new one.
    const row = one(sources);
    const checkbox =
      row && one([...row.querySelectorAll<HTMLInputElement>('input[type="checkbox"]')]);
    return {
      ...result("ready"),
      sourceCount: sources.length,
      dialogCount: dialogs.length,
      sourceReady:
        !!row && !row.matches(".shimmer") && !!checkbox && (checkbox as HTMLInputElement).checked,
      chooser: !!dialog && !!named(dialog, copied),
    };
  }
  if (operation === "dismiss" && dialogs.length === 0) return result("ready");

  let button: HTMLButtonElement | undefined;
  let input: Element | undefined;
  let form: Element | undefined;
  const prior =
    operation === "send" ? query(document, ".from-user-container, .to-user-container") : [];
  const priorTexts = prior.map((node) => (node as HTMLElement).innerText);
  const knownIds =
    operation === "create"
      ? [...document.querySelectorAll<HTMLAnchorElement>("a[href]")]
          .map((link) => {
            const plain = link.href.endsWith(addSourceSuffix)
              ? link.href.slice(0, -addSourceSuffix.length)
              : link.href;
            return /^https:\/\/notebook(?:lm)?\.google\.com\/notebook\/([0-9a-f-]{36})$/u.exec(
              plain
            )?.[1];
          })
          .filter((id): id is string => id !== undefined)
      : [];
  if (operation === "create") {
    if (dialogs.length !== 0) return result("unavailable");
    const matches = matchingButtons(document, ["New notebook", "Nuevo cuaderno"]);
    if (matches.length === 0) return result("missing");
    if (matches.length !== 1 || !enabled(matches[0])) return result("unavailable");
    button = matches[0];
  }
  if (operation === "paste" && dialog && sources.length === 0) button = named(dialog, copied);
  if (operation === "insert") {
    if (!dialog || sources.length !== 0 || text === undefined) return result("unavailable");
    const buttons = matchingButtons(dialog, insert);
    const fields = query(dialog, "textarea");
    if (buttons.length > 1 || fields.length > 1) return result("unavailable");
    input = fields[0];
    if (
      input &&
      (!(input instanceof HTMLTextAreaElement) ||
        !enabled(input) ||
        input.readOnly ||
        input.value !== "")
    ) {
      return result("unavailable");
    }
    // Only missing controls in a unique dialog are safe to poll. No text has been written.
    if (!buttons.length || !input) return result("missing");
    button = buttons[0];
  }
  if (operation === "dismiss" && dialog && named(dialog, copied))
    button = named(dialog, ["Close", "Cerrar"]);
  if (operation === "send" && dialogs.length === 0) {
    input = chatInput();
    form = chatForm(input) ?? undefined;
    button = form && chatSend(form);
  }
  if (!button) return result("missing");
  const blocked = operation === "insert" ? "unavailable" : "missing";
  if (text !== undefined) {
    if (
      !(input instanceof HTMLTextAreaElement) ||
      !enabled(input) ||
      input.readOnly ||
      input.value !== ""
    )
      return result(blocked);
    const setValue = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")?.set;
    if (!setValue) return result(blocked);
    if (!allowed()) return result(atTarget() ? "expired" : "redirect");
    setValue.call(input, text);
    input.dispatchEvent(new Event("input", { bubbles: true }));
    // The UI may enable submit on a later tick. Only wait for the same controls;
    // never write again or accept a replacement field, button, or turn history.
    const enableBy = Math.min(expires, Date.now() + 3_000);
    for (;;) {
      if (!atTarget()) return result("redirect");
      const currentDialogs = query(document, '[role="dialog"]');
      const field = operation === "send" ? chatInput() : dialog && one(query(dialog, "textarea"));
      const current =
        operation === "send" && currentDialogs.length === 0 && form && chatForm(field) === form
          ? chatSend(form)
          : operation === "insert" &&
            dialog &&
            one(currentDialogs) === dialog &&
            query(document, ".single-source-container").length === 0 &&
            named(dialog, insert);
      if (
        current !== button ||
        field !== input ||
        input.value !== text ||
        !enabled(input) ||
        input.readOnly
      )
        return result(blocked);
      if (operation === "send") {
        const currentTurns = query(document, ".from-user-container, .to-user-container");
        if (
          currentTurns.length !== prior.length ||
          prior.some(
            (node, index) =>
              currentTurns[index] !== node || (node as HTMLElement).innerText !== priorTexts[index]
          )
        )
          return result(blocked);
      }
      const remaining = enableBy - Date.now();
      if (remaining <= 0) return result(blocked);
      if (enabled(button)) break;
      await new Promise<void>((resolve) => setTimeout(resolve, Math.min(25, remaining)));
    }
  }
  if (!enabled(button)) return result(blocked);
  if (!allowed()) return result(atTarget() ? "expired" : "redirect");
  button.click();
  return { ...result("ready", true), prior, priorTexts, knownIds, sourceCount: sources.length };
}

// The handle retains the pre-click DOM node identities in the same document.
// A rerender that replaces history is inconclusive, even if all texts match.
export function inspectTurn(
  state: Awaited<ReturnType<typeof notebookUi>>,
  {
    href,
    alternateHref,
    question,
    limit,
  }: {
    href: string;
    alternateHref: string;
    question: string;
    limit: number;
  }
) {
  const result = (matched: boolean, answer = "", truncated = false, refused = false) => ({
    href: location.href,
    matched,
    answer,
    truncated,
    refused,
  });
  if (location.href !== href && location.href !== alternateHref) return result(false);
  const visible = (el: Element) =>
    el.getClientRects().length !== 0 &&
    !el.closest('[hidden], [inert], [aria-hidden="true"]') &&
    getComputedStyle(el).visibility === "visible";
  const turns = [...document.querySelectorAll(".from-user-container, .to-user-container")].filter(
    visible
  );
  if (
    !state.prior.every(
      (node, i) => node === turns[i] && (node as HTMLElement).innerText === state.priorTexts[i]
    )
  ) {
    return result(false);
  }
  const [user, response, extra] = turns.slice(state.prior.length);
  const normalize = (text: string) => text.trim().replace(/\s+/gu, " ");
  if (
    extra ||
    !user?.matches(".from-user-container") ||
    normalize((user as HTMLElement).innerText) !== normalize(question)
  )
    return result(false);
  if (!response?.matches(".to-user-container") || response.closest('[aria-busy="true"]'))
    return result(true);
  // Playwright serializes this callback separately from notebookUi.
  const labelText = (node: Node): string => {
    if (node.nodeType === 3) return node.textContent ?? "";
    if (node.nodeType !== 1) return "";
    const el = node as Element;
    if (
      el.matches(
        'mat-icon, .material-icons, [class*="material-symbols"], [aria-hidden="true"], [hidden], [inert]'
      )
    )
      return "";
    const style = getComputedStyle(el);
    if (style.display === "none" || style.visibility !== "visible") return "";
    return [...node.childNodes].map(labelText).join("");
  };
  const noteText = ["Save to note", "Guardar en las notas"];
  const noteAria = [...noteText, "Save message to a note", "Guardar el mensaje en una nota"];
  const complete = [...response.querySelectorAll("button")].filter((button) => {
    if (!visible(button) || button.matches(':disabled, [aria-disabled="true"]')) return false;
    const aria = button.getAttribute("aria-label");
    return aria === null
      ? noteText.includes(normalize(labelText(button)))
      : noteAria.includes(aria.trim());
  });
  const texts = [...response.querySelectorAll<HTMLElement>(".message-text-content")].filter(
    visible
  );
  if (texts.length !== 1) return result(true);
  const answerText = (node: Node): string => {
    if (node.nodeType === 3) return node.textContent ?? "";
    if (node.nodeType !== 1) return "";
    const el = node as Element;
    if (
      el.matches(
        'button, [role="button"], mat-expansion-panel, mat-expansion-panel-header, details, summary, ' +
          'mat-icon, .material-icons, [class*="material-symbols"], google-symbols, .google-symbols, [aria-hidden="true"], [hidden], [inert]'
      )
    )
      return "";
    const style = getComputedStyle(el);
    if (style.display === "none" || style.visibility !== "visible") return "";
    if (el.matches("br")) return " ";
    const text = [...node.childNodes].map(answerText).join("");
    return el.matches("p, div, li, blockquote, pre, h1, h2, h3, h4, h5, h6, tr, td, th")
      ? ` ${text} `
      : text;
  };
  const raw = normalize(texts[0].innerText);
  const text = normalize(answerText(texts[0])).replace(/\s+([.,;:!?])/gu, "$1");
  const incomplete = (value: string) =>
    !value ||
    value === normalize(question) ||
    value === "Checking the Details..." ||
    /^(thinking|generating|loading)\s*(?:\.{3}|…)?$/iu.test(value) ||
    state.priorTexts.some((prior) => normalize(prior) === value);
  if (incomplete(raw) || incomplete(text)) return result(true);
  if (
    [raw, text].some(
      (value) =>
        value === "The system was unable to answer." ||
        /^NotebookLM can[’']t answer this question\.?$/u.test(value)
    )
  ) {
    return result(true, "", false, true);
  }
  if (complete.length !== 1) return result(true);
  // Keep a surrogate pair intact at the output boundary.
  return result(true, text.slice(0, limit).replace(/[\uD800-\uDBFF]$/u, ""), text.length > limit);
}
