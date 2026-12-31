import { getConfiguration } from "@minsky/domain/configuration/index";
import { log } from "@minsky/shared/logger";
import { getLoggableErrorSummary } from "@minsky/domain/schemas/error";

/** The trial of a process per reply (mt#7117). A configuration that cannot be read means off. */
export function processPerReplyEnabled(): boolean {
  try {
    return getConfiguration().cockpit?.drivenSession?.processPerReply === true;
  } catch (err: unknown) {
    log.warn("[driven-session] could not read cockpit.drivenSession.processPerReply; it is off", {
      error: getLoggableErrorSummary(err),
    });
    return false;
  }
}
