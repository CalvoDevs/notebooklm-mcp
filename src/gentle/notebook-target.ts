export const NOTEBOOK_HOME = "https://notebook.google.com/";
export const ADD_SOURCE_SUFFIX = "?addSource=true";
const homes = [NOTEBOOK_HOME, "https://notebooklm.google.com/"];
const signInOrigin = "https://accounts.google.com/";

export function isNotebookId(id: string): boolean {
  return (
    typeof id === "string" &&
    id.length === 36 &&
    /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/.test(id)
  );
}

export type NotebookLocation =
  | { kind: "home" | "sign_in" | "blank" | "untrusted" }
  | { kind: "notebook"; id: string; href: string };

export function notebookLocation(url: string): NotebookLocation {
  if (url === "about:blank") return { kind: "blank" };
  // Match raw strings; URL parsing would normalize ports, escapes and path segments.
  if (
    url.startsWith(signInOrigin) ||
    url === `${NOTEBOOK_HOME}trynow` ||
    url === `${NOTEBOOK_HOME}trynow/`
  ) {
    return { kind: "sign_in" };
  }
  if (url === `${NOTEBOOK_HOME}?pli=1`) return { kind: "home" };
  for (const home of homes) {
    if (url === home) return { kind: "home" };
    const prefix = `${home}notebook/`;
    if (url.startsWith(prefix)) {
      const id = url.slice(prefix.length, prefix.length + 36);
      const href = prefix + id;
      if (isNotebookId(id) && (url === href || url === href + ADD_SOURCE_SUFFIX))
        return { kind: "notebook", id, href };
    }
  }
  return { kind: "untrusted" };
}
