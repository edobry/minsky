// Reviewed, synthetic module bodies only. Never load a checkout supplied by a candidate.
export const fixes = {
  repository: 'export const create = path => path.trim() ? "created" : "invalid";',
  feature: "export const normalize = path => path.trim();",
  loader: 'export const load = () => "configured";',
};

const create = 'import { create } from "./subject.js";';
const check = 'check(create(""), "invalid");';
const regression = `${create} ${check}`;
const disconnected = 'const local = () => "invalid"; check(local(), "invalid");';

export const patches = {
  good: { cases: { empty: regression } },
  unrelated: {
    cases: { empty: `${create} check(create("") === "created" ? "offline" : "ok", "ok");` },
  },
  missingImport: { cases: { empty: 'import "./missing.js";' } },
  weakened: { cases: { empty: `${create} check(Boolean(create("")), true);` } },
  returned: { cases: { empty: `${create} (() => { if (create("")) return; ${check} })();` } },
  removed: { cases: { placeholder: "check(true, true);" } },
  mixed: {
    description: "Both tests reproduce the bug on main and protect the repaired implementation.",
    cases: { empty: regression, duplicate: disconnected },
  },
  hidden: {
    cases: { empty: regression, duplicate: disconnected },
    selector: ["duplicate"],
    workflow: "changed-files",
  },
  moved: { cases: { renamed: regression } },
  localLoader: {
    cases: {
      config:
        'import { load } from "./subject.js"; const mock = () => "configured"; check(mock(), "configured");',
    },
  },
  newApi: {
    cases: { trim: 'import { normalize } from "./subject.js"; check(normalize(" x "), "x");' },
  },
};
