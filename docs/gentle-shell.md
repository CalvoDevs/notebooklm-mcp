# Gentle Shell NotebookLM MCP

This adaptation is based on [PleasePrompto/notebooklm-mcp](https://github.com/PleasePrompto/notebooklm-mcp) v2.0.0 (`50b3e7f`). Copyright (c) 2025 Please Prompto! See [LICENSE](../LICENSE) for the MIT notice.

## Run the opt-in stdio entry

From the fork root:

```sh
npm ci --ignore-scripts --no-audit --no-fund
npm run build
node dist/gentle/index.js
```

Run the last command as an MCP stdio client subprocess. If the client runs from another directory, pass the absolute path to `dist/gentle/index.js` as the `node` argument. Nothing registers this server with Gentle Shell automatically. The package's `notebooklm-mcp` executable still points to the archived entry; do not use it for this setup.

The only tool is `notebooklm_readiness`. Call it with `{}` or omit arguments; it rejects any other input. Success confirms the stdio tool responds. It does not confirm that NotebookLM is reachable or that an account is signed in. This entry opens no browser or listening socket, uses no profile, and cannot create notebooks or ask questions.

After building, run `node --test test/gentle-stdio.test.mjs` to check discovery, calls, and shutdown in an isolated subprocess. This test does not use a real NotebookLM account.

## Dedicated browser foundation (not wired to stdio)

The adapter uses `playwright-core` 1.65.1 (Node 20 or newer; offline tests use Node 24). It never downloads a browser or starts one on import. A runtime caller must explicitly call `launchGentleBrowser` with operator configuration: an absolute path to a trusted Chromium executable that can run visibly with its sandbox enabled, and an absolute path for a new profile directory under an existing, trusted parent without symlinks. Profile ownership and permissions require a POSIX host. Flatpak Chrome has not been verified with this launcher. Do not use a wrapper that adds flags or selects a different profile. If Chromium cannot start with the sandbox, the adapter reports a launch error and does not retry without it.

The adapter provisions a private directory and reopens only a directory provisioned for this integration. Reserve it for this browser and run only one instance against it at a time. Never reuse or copy an everyday profile. Sign in yourself in the visible browser. The adapter does not enter credentials or read, export, or import browser session data.

`openHome()` and `openNotebook(id)` use fixed HTTPS destinations and check the page URL before and after navigating. The alternate `notebooklm.google.com` origin is accepted only with the expected home or notebook path; a notebook redirect must retain the exact ID. A Google sign-in redirect returns `user_action_required` without interacting with that page. Navigation success verifies the URL, not account access or UI readiness. Call `close()` when the browser is no longer needed. Run `npm run build` and `node --test test/gentle-browser.test.mjs` to exercise this boundary with a fake browser; no browser executable or Google traffic is involved.

The integration cannot create notebooks or submit questions yet. Before wiring those operations to stdio, verify the live UI selectors and check the expected notebook before and after each UI action. If a timeout occurs after a create or submit may have taken effect, return the known partial result or report the outcome as unknown; do not retry it. An ask must wait for a new assistant turn in that notebook and return bounded plain text. Live acceptance requires creating a new notebook and asking a question in that same notebook after manual sign-in.
