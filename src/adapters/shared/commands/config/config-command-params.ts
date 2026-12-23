/**
 * Parameters shared by the config commands (repo, workspace, json, sources).
 */

import { CommonParameters, ConfigParameters, composeParams } from "../../common-parameters";

export const configCommandParams = composeParams(
  {
    repo: CommonParameters.repo,
    workspace: CommonParameters.workspace,
    json: CommonParameters.json,
  },
  {
    sources: ConfigParameters.sources,
  }
);
