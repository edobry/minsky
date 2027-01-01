import type { DemandModel, DemandSummary } from "./task-sizing-model";

// Aggregate parameters only. Reproduce with scripts/evaluate-task-sizing.ts.
// Publish both fits under a new version whenever inputs or coefficients change.
// The first READY forecasts omitted the reference. Retain v2 indefinitely
// for those events, even when a later fit replaces the active constants.
export const legacySizingV2 = {
  version: "minsky-2026-12-24-v2",
  before: "2026-12-24",
  medians: { breadth: 9, workload: 1_819_312 },
  breadthLimits: { smallMax: 6, mediumMax: 13 },
  workloadLimits: { smallMax: 1376191.5000000002, mediumMax: 3408378.499999999 },
} as const;
export const SIZING_VERSION = legacySizingV2.version;
// Median targets of the same pre-cutoff observations as each fit, rounded to whole units.
export const sizingMedians = legacySizingV2.medians;
export const sizingFits = {
  breadth: {
    before: legacySizingV2.before,
    support: 423,
    boundaries: legacySizingV2.breadthLimits,
    model: {
      intercept: 2.149032564691999,
      terms: [
        {
          field: "titleLength",
          center: 4.523185098903817,
          scale: 0.23515087643423968,
          min: 39,
          max: 176,
          coefficient: 0.018618808960616975,
        },
        {
          field: "scopeLength",
          center: 6.589292556673445,
          scale: 0.5195877933199051,
          min: 120,
          max: 3132,
          coefficient: 0.226634037955421,
        },
        {
          field: "verificationLength",
          center: 6.830600460442741,
          scale: 0.5095146790524516,
          min: 176,
          max: 4876,
          coefficient: 0.39652213923250257,
        },
        {
          field: "criteria",
          center: 1.7038135368914453,
          scale: 0.3328284929697302,
          min: 1,
          max: 22,
          coefficient: 0.224070696299457,
        },
        {
          field: "checks",
          center: 1.289835324885437,
          scale: 0.28450078454029964,
          min: 1,
          max: 8,
          coefficient: 0.45144209453045947,
        },
        {
          field: "files",
          center: 1.4470059450300587,
          scale: 0.8034770745741082,
          min: 0,
          max: 30,
          coefficient: 0.8302172072362118,
        },
        {
          field: "roots",
          center: 0.8622858740033174,
          scale: 0.5117887724701412,
          min: 0,
          max: 10,
          coefficient: -0.3952600363587785,
        },
        {
          field: "codeSpans",
          center: 2.4370376351383523,
          scale: 0.8209330205758678,
          min: 0,
          max: 76,
          coefficient: -0.04039189761145085,
        },
        {
          field: "checkboxes",
          center: 1.3039366919605875,
          scale: 0.8108317663885052,
          min: 0,
          max: 22,
          coefficient: 0.7134931904793707,
        },
        {
          field: "verificationTerms",
          center: 1.3179889510740155,
          scale: 0.7948785187442216,
          min: 0,
          max: 39,
          coefficient: -0.7046043157104602,
        },
        {
          field: "boundaryTerms",
          center: 0.18128472809542143,
          scale: 0.4269729878453954,
          min: 0,
          max: 7,
          coefficient: 0.012032746694304802,
        },
        {
          field: "dependencies",
          center: 0.03305136323133638,
          scale: 0.15467129092187903,
          min: 0,
          max: 2,
          coefficient: 0.23452634701950684,
        },
        {
          field: "parent",
          center: 0.19991478966504356,
          scale: 0.3140134546189707,
          min: 0,
          max: 1,
          coefficient: -0.13737209415194562,
        },
      ],
      lowRatio: 0.33562698751342357,
      highRatio: 2.7979615940723366,
      upperThirdAt: 10.06063503257328,
    },
  },
  workload: {
    before: legacySizingV2.before,
    support: 144,
    boundaries: legacySizingV2.workloadLimits,
    model: {
      intercept: 14.654099238666143,
      terms: [
        {
          field: "titleLength",
          center: 4.568336545850882,
          scale: 0.21332368292994172,
          min: 54,
          max: 155,
          coefficient: -0.5615796148156135,
        },
        {
          field: "scopeLength",
          center: 6.527549366204713,
          scale: 0.4658052911136421,
          min: 149,
          max: 2036,
          coefficient: 0.5804599622008696,
        },
        {
          field: "verificationLength",
          center: 6.957787183059024,
          scale: 0.49761227640864325,
          min: 251,
          max: 4876,
          coefficient: 0.6317390673050602,
        },
        {
          field: "criteria",
          center: 1.7942967988705634,
          scale: 0.32185870495614355,
          min: 2,
          max: 22,
          coefficient: 0.3513882092446961,
        },
        {
          field: "checks",
          center: 1.3386611103504924,
          scale: 0.2652224763965943,
          min: 1,
          max: 7,
          coefficient: -0.3150111447776503,
        },
        {
          field: "files",
          center: 1.334030557589304,
          scale: 0.6806219413289624,
          min: 0,
          max: 21,
          coefficient: -0.04230919831949474,
        },
        {
          field: "roots",
          center: 0.8703593809418376,
          scale: 0.4797495774621888,
          min: 0,
          max: 8,
          coefficient: 0.43604268720846345,
        },
        {
          field: "codeSpans",
          center: 2.3138257615330815,
          scale: 0.9006589182659526,
          min: 0,
          max: 76,
          coefficient: -0.8557083025897633,
        },
        {
          field: "checkboxes",
          center: 1.5798400654025535,
          scale: 0.6609969087532653,
          min: 0,
          max: 22,
          coefficient: 0.10551497459162151,
        },
        {
          field: "verificationTerms",
          center: 1.412696608560464,
          scale: 0.8056155558340161,
          min: 0,
          max: 25,
          coefficient: 0.25303073667662357,
        },
        {
          field: "boundaryTerms",
          center: 0.13878203968029046,
          scale: 0.3562164212605213,
          min: 0,
          max: 5,
          coefficient: 0.3159591782789723,
        },
        {
          field: "dependencies",
          center: 0.04613742870241439,
          scale: 0.18150691938584387,
          min: 0,
          max: 2,
          coefficient: 0.4409620938014792,
        },
        {
          field: "parent",
          center: 0.24067610436109188,
          scale: 0.3299984484139448,
          min: 0,
          max: 1,
          coefficient: 0.27891773164325484,
        },
      ],
      lowRatio: 0.34506555849350296,
      highRatio: 4.193762377557689,
      upperThirdAt: 2588830.001509384,
    },
  },
} satisfies Record<
  "breadth" | "workload",
  {
    before: string;
    support: number;
    boundaries: { smallMax: number; mediumMax: number };
    model: DemandModel;
  }
>;

const sonnet56 = "claude-sonnet-5-6";
const opus56 = "claude-opus-5-6";
const fable52 = "claude-fable-5-2";

export const workerHistory = {
  [opus56]: {
    count: 30,
    largeCount: 28,
    p10: 3487178,
    p50: 6746954,
    p80: 11101022,
    p90: 14462280,
  },
  [sonnet56]: {
    count: 98,
    largeCount: 5,
    p10: 671472,
    p50: 1383677,
    p80: 1984352,
    p90: 2302374,
  },
  [fable52]: {
    count: 16,
    largeCount: 15,
    p10: 4817637,
    p50: 7603027,
    p80: 9880432,
    p90: 12779948,
  },
} satisfies Record<string, DemandSummary>;

// Immutable release. These are first-worker weighted units from the corrected
// pre-Dec 24 cohort. Publish a new version rather than changing a recorded table.
export const capacityV1 = {
  version: "pooled-input-rate-2026-12-24-v1",
  before: "2026-12-24",
  support: 207,
  byModel: {
    [sonnet56]: { low: 797_024, estimate: 1_681_968, high: 4_146_030 },
    [opus56]: { low: 1_594_049, estimate: 3_363_937, high: 8_292_060 },
    [fable52]: { low: 3_188_097, estimate: 6_727_873, high: 16_584_121 },
  },
} as const;

// Pin the factors used for the V1 table. The prices in live accounting can
// change or disappear without changing a replay of this release.
export const capacityInputFactorsV1 = {
  [sonnet56]: 1,
  [opus56]: 2,
  [fable52]: 4,
} as const satisfies Record<keyof typeof capacityV1.byModel, number>;
