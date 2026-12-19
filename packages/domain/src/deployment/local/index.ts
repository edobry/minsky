/**
 * Local deployment adapter (mt#5327): registers `platform: "local"`.
 */

import { registerAdapter } from "../registry";
import { localAdapterFactory } from "./adapter";

registerAdapter("local", localAdapterFactory);

export {
  LocalDeploymentAdapter,
  LocalRestartRequiredError,
  LocalCheckoutBehindError,
  LocalSchemaNotCurrentError,
  localAdapterFactory,
  localRestartRemedy,
} from "./adapter";
export type { HealthFetcher } from "./adapter";
