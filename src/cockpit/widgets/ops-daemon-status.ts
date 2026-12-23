/**
 * The ops daemon's status widget (mt#5516): the shared daemon rows plus one
 * entry per background loop. See `daemon-status.ts` for the payload and the
 * loop anomalies.
 */

import type { WidgetModule } from "../types";
import {
  createDaemonStatusWidget,
  OPS_DAEMON_WIDGET_ID,
  realDaemonStatusDeps,
} from "./daemon-status";

/** The deploy config this card reads: `services/minsky-ops/deploy.config.ts`. */
export const OPS_SERVICE = "minsky-ops";

/** Used only when that deploy config cannot be read. */
export const FALLBACK_OPS_HEALTH_URL = "http://127.0.0.1:48767/health";

export const opsDaemonStatusWidget: WidgetModule = createDaemonStatusWidget(
  {
    id: OPS_DAEMON_WIDGET_ID,
    title: "Ops daemon",
    label: "ops daemon status",
    fallbackHealthUrl: FALLBACK_OPS_HEALTH_URL,
    withLoops: true,
  },
  realDaemonStatusDeps(OPS_SERVICE)
);
