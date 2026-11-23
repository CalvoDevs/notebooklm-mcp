export const NOTEBOOK_HOME = "https://notebook.google.com/";
const homes = [NOTEBOOK_HOME, "https://notebooklm.google.com/"];
const signInOrigin = "https://accounts.google.com/";

export function isNotebookId(id: string): boolean {
  return typeof id === "string" && id.length === 36 &&
    /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/.test(id);
}

export type NotebookLocation =
  | { kind: "home" | "sign_in" | "blank" | "untrusted" }
  | { kind: "notebook"; id: string };

export function notebookLocation(url: string): NotebookLocation {
  if (url === "about:blank") return { kind: "blank" };
  if (url.startsWith(signInOrigin)) return { kind: "sign_in" };
  // Match raw strings; URL parsing would normalize ports, escapes and path segments.
  for (const home of homes) {
    if (url === home) return { kind: "home" };
    const prefix = `${home}notebook/`;
    if (url.startsWith(prefix)) {
      const id = url.slice(prefix.length);
      if (isNotebookId(id)) return { kind: "notebook", id };
    }
  }
  return { kind: "untrusted" };
}
