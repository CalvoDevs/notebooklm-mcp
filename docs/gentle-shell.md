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

## Browser setup for a later release

There is no browser setup step for this entry. Once the browser flow is implemented and its offline checks pass, start it manually in a visible, standard Playwright browser with a dedicated persistent profile for this integration. Sign in to NotebookLM yourself in that window. Do not reuse or copy your everyday browser profile, export session data, or work around a sign-in challenge. Keep automatic browser startup off until the flow has been verified. Live acceptance requires creating a new notebook and asking a question in that same notebook after you sign in.
