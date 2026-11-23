# Gentle Shell NotebookLM MCP

This adaptation is based on [PleasePrompto/notebooklm-mcp](https://github.com/PleasePrompto/notebooklm-mcp) v2.0.0 (`50b3e7f`). Copyright (c) 2025 Please Prompto! See [LICENSE](../LICENSE) for the MIT notice.

## Run the opt-in stdio entry

From the fork root:

```sh
npm ci --ignore-scripts --no-audit --no-fund
npm run build
node dist/gentle/index.js
```

Run the last command as an MCP stdio client subprocess. If the client runs from another directory, use the absolute path to `dist/gentle/index.js`. Nothing registers this server automatically. The package's `notebooklm-mcp` executable still points to the archived entry; do not use it for this setup.

| Tool | Arguments | Result |
| --- | --- | --- |
| `notebooklm_readiness` | `{}` or omitted | Confirms stdio readiness. It never starts a browser, prepares a profile, or checks a Google account. |
| `notebooklm_create` | `{}` or `{"sourceText":"…"}` | Creates a notebook. Pass nonblank pasted text (at most 20,000 UTF-16 code units) only if the user has authorized sending it to Google NotebookLM. |
| `notebooklm_ask` | `{"notebookId":"…","question":"…"}` | Asks in the most recent notebook created by this server, while the browser remains on that notebook. The question must be nonblank and at most 4,000 UTF-16 code units. |

The create and ask tools return JSON as MCP text content. Use the `notebookId` returned by create; an ID from a previous process or from the NotebookLM home page is not accepted. The server accepts no URL, file path, or browser options from tool callers. It does not click citations. An answer contains plain text (at most 12,000 UTF-16 code units) and a `truncated` flag. A refusal returns `refused` instead of answer text.

A failure before a submit reports `not_attempted`. If a click may have committed without confirmation, the outcome is `unknown`. If creation was confirmed but adding the source failed, the result still includes the notebook ID and the source outcome. A confirmed question with no attributable final answer returns `timeout` with `submission: "confirmed"`; further asks in that notebook return `pending_turn` without submitting. The server never automatically retries a mutation. Inspect any partial or uncertain result before requesting a new create.

If a newly created notebook stays on its plain URL for five seconds with no sources or dialogs, the server opens that notebook's exact `?addSource=true` URL once. It still requires the empty source chooser before allowing questions in the notebook. If the chooser never appears after that navigation, create can return `timeout` with the notebook ID and `source: "not_attempted"`.

Create has a 90-second workflow deadline after opening the dashboard. Set the MCP client's tool-call timeout above that deadline plus browser startup and dashboard navigation (each can take up to 15 seconds); 150 seconds is a practical starting point. Ask retains its 45-second workflow deadline.

## Dedicated browser setup

Set both variables in the stdio subprocess environment:

- `GENTLE_NOTEBOOKLM_CHROMIUM`: absolute path to a trusted Chromium executable. Do not use a wrapper that adds flags or selects another profile.
- `GENTLE_NOTEBOOKLM_PROFILE`: absolute path to a new profile root under an existing trusted parent without symlinks. The server provisions a private directory and will only reopen a directory it provisioned. Profile ownership checks require a POSIX host.

The first valid create request with both settings starts the visible browser. It uses `playwright-core` 1.65.1 (Node 20 or newer) and requires the Chromium sandbox. It does not download Chromium or retry without the sandbox. Keep the profile separate from everyday browsing and run only one instance against it.

Flatpak Chrome cannot write its dedicated profile under `~/.local/share/`. Put the profile under `~/.var/app/com.google.Chrome/data/`; the production profile root is `/home/rdk/.var/app/com.google.Chrome/data/gentle-notebooklm`.

If the browser is already on Google sign-in or the public NotebookLM page at `https://notebook.google.com/trynow` (with or without the trailing slash), or reaches one of those pages while opening NotebookLM home, create returns `user_action_required` with `creation: "not_attempted"`. The server stops without clicking Create or navigating further. If a click on Create from the dashboard redirects to one of those pages before creation is confirmed, the result is `user_action_required` with `creation: "unknown"`. The server does not retry.

Keep the same Gentle Shell session open. Sign in yourself in the visible dedicated browser opened by the MCP. Before requesting create again, check that this browser shows the actual NotebookLM dashboard with the notebook list and a create control. The exact URL `https://notebook.google.com/?pli=1` is also accepted as a dashboard URL; the address alone does not confirm sign-in. The server does not sign in, switch browsers or profiles, or read, export, or import browser session data. If you cannot confirm the dashboard or a mutation returns `unknown`, stop and inspect the browser before making another request.

## Offline checks and live acceptance

```sh
npm run build
node --test test/gentle-notebooklm-flow.test.mjs
node --test test/gentle-browser.test.mjs test/gentle-stdio.test.mjs
```

These checks use synthetic pages and an isolated stdio subprocess; they do not launch Chromium or contact Google. Live acceptance is pending. Use a new notebook created for that check, not an existing notebook. Confirm that creation opens the source chooser, optional pasted text produces a source row, and asking returns a new answer from the same notebook.

[Create help](https://support.google.com/gemininotebook/answer/16206563), [source help](https://support.google.com/gemininotebook/answer/16215270), and [chat help](https://support.google.com/gemininotebook/answer/16179559) describe the Google workflow. Control labels were checked only in Spanish (`es`, observed as `es-DO`) and English (`en`). The chat Send button must be in the form with `textarea.query-box-input`; the separate web-source search button is not used. The refusal text and dashboard links used to exclude existing notebooks still need live verification. A changed layout can leave a click unconfirmed or stop the workflow before a click; the server does not fall back to another selector or label.
