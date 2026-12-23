/**
 * The cockpit daemon's status widget (mt#5516): the shared daemon rows, read
 * by the daemon about itself over its own health route.
 *
 * It is served by the process it describes, so a stopped cockpit shows no
 * card at all and this one can never render "down". What it can show is the
 * commit the daemon runs, when it started, whether it is behind its checkout,
 * and how often the tray has restarted it. See `daemon-status.ts`.
 */

import type { WidgetModule } from "../types";
import {
  COCKPIT_DAEMON_WIDGET_ID,
  createDaemonStatusWidget,
  realDaemonStatusDeps,
} from "./daemon-status";

/** The deploy config this card reads: `services/cockpit/deploy.config.ts`. */
export const COCKPIT_SERVICE = "cockpit";

/** Used only when that deploy config cannot be read. */
export const FALLBACK_COCKPIT_HEALTH_URL = "http://127.0.0.1:3737/api/health";

export const cockpitDaemonStatusWidget: WidgetModule = createDaemonStatusWidget(
  {
    id: COCKPIT_DAEMON_WIDGET_ID,
    title: "Cockpit daemon",
    label: "cockpit daemon status",
    fallbackHealthUrl: FALLBACK_COCKPIT_HEALTH_URL,
    withLoops: false,
  },
  realDaemonStatusDeps(COCKPIT_SERVICE)
);
