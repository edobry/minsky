/**
 * Not-deployed adapter (mt#5485): registers `platform: "not-deployed"`.
 */

import { registerAdapter } from "../registry";
import { notDeployedAdapterFactory } from "./adapter";

registerAdapter("not-deployed", notDeployedAdapterFactory);

export { NotDeployedAdapter, ServiceNotDeployedError, notDeployedAdapterFactory } from "./adapter";
