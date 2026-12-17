/**
 * Under Bun, console.log and friends write to the file descriptor directly instead of
 * going through process.stdout.write / process.stderr.write (as Node does).
 * The logging tests capture output with the test-console package, which patches
 * process.stdout.write, so under Bun they would see nothing.
 *
 * This module routes the console methods through the process streams when running on Bun.
 * It must be loaded before sri4node's consoleProxy, which stores the console methods it finds
 * when it is loaded. An import at the top of tests.ts is not enough, because Bun evaluates
 * an imported CommonJS module (such as the CJS bundle) before the ES modules imported above it.
 * So it is loaded with mocha's --require option (cfr. run_mocha in package.json.scripts.sh).
 * On Node it does nothing.
 */
import { format } from "util";

if (process.versions.bun) {
  const toStdout = (...args: unknown[]) => {
    process.stdout.write(`${format(...args)}\n`);
  };
  const toStderr = (...args: unknown[]) => {
    process.stderr.write(`${format(...args)}\n`);
  };
  console.log = toStdout;
  console.info = toStdout;
  console.debug = toStdout;
  console.error = toStderr;
  console.warn = toStderr;
}

export {};
