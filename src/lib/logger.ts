import * as core from '@actions/core';

/**
 * Stops text from acting as a workflow command.
 *
 * The runner treats any stdout line that starts with `::` (after leading
 * whitespace) as a command, such as `::add-mask::` or `::set-output`. Log
 * lines here carry text the action does not control: API responses, run ids
 * and statuses, the output of mb-local. A zero-width space after the first
 * colon keeps such a line readable while the runner no longer parses it.
 *
 * warning() and error() need none of this: core escapes their message into
 * the data of a command of its own.
 */
export function neutralizeCommands(message: string): string {
  return message.replace(/^(\s*):(?=:)/gm, '$1:​');
}

// Thin wrapper over @actions/core so the rest of the code never imports core
// directly (keeps units testable and gives one place to tweak formatting).
export const logger = {
  info(message: string): void {
    core.info(neutralizeCommands(message));
  },
  warning(message: string): void {
    core.warning(message);
  },
  error(message: string): void {
    core.error(message);
  },
  debug(message: string): void {
    core.debug(message);
  },
  startGroup(name: string): void {
    core.startGroup(name);
  },
  endGroup(): void {
    core.endGroup();
  },
};

export type Logger = typeof logger;
