#!/usr/bin/env node
/**
 * azure-devops-warden bin launcher.
 *
 * Committed so it exists when npm validates the `bin` path at pack time,
 * before the build has run. It loads the built dist/cli.js and calls the
 * exported `run()`.
 */

import(new URL("../dist/cli.js", import.meta.url).href)
  .then((mod) => mod.run(process.argv.slice(2)))
  .catch((err) => {
    process.stderr.write(`azure-devops-warden: fatal: ${err?.message ?? err}\n`);
    process.exit(3);
  });
