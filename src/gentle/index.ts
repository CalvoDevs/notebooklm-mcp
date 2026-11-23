import { startGentleStdio } from "./stdio.js";

startGentleStdio().catch(() => {
  process.stderr.write("Could not start Gentle NotebookLM stdio.\n");
  process.exitCode = 1;
});
