/**
 * What Claude work costs, for one allowance in one period (mt#5794): points of the weekly
 * allowance per million weighted tokens (`transcript-usage.ts` defines the weights).
 */

/** The shared week, or the separate week that only Fable draws on. */
export type ClaudeCostScope = "all" | "model:fable";

interface MeasuredPeriod {
  readonly scope: ClaudeCostScope;
  /** Usable windows behind the answer. */
  readonly windows: number;
  /**
   * Epoch ms. The part of the asked range with one boost state; a figure says nothing about
   * use outside it.
   */
  readonly periodStart: number;
  readonly periodEnd: number;
}

export type ClaudeCostFigure =
  | (MeasuredPeriod & {
      readonly kind: "figure";
      /** All points moved divided by all weighted tokens, over the usable windows. */
      readonly pointsPerMillion: number;
      /**
       * Lower and upper quartile of the window ratios, widened by the meter's rounding. One very
       * large window can pull `pointsPerMillion` outside them.
       */
      readonly low: number;
      readonly high: number;
      /** Too few windows to rely on yet. */
      readonly provisional: boolean;
    })
  | (MeasuredPeriod & {
      readonly kind: "abstained";
      readonly reason: "no-readings" | "too-few-windows";
    });
