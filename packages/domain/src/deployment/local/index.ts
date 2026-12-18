/**
 * Local deployment adapter (mt#5327): registers `platform: "local"`.
 */

import { registerAdapter } from "../registry";
import { localAdapterFactory } from "./adapter";

registerAdapter("local", localAdapterFactory);

export {
  LocalDeploymentAdapter,
  LocalRestartRequiredError,
  LocalSchemaNotCurrentError,
  localAdapterFactory,
} from "./adapter";
export type { HealthFetcher } from "./adapter";
