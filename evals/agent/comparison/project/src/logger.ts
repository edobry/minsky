// Messages go to standard output. A test run stays quiet, so that its output shows only the results.
const quiet = process.env.NODE_ENV === "test";

export const log = {
  info(message: string): void {
    if (!quiet) console.log(message);
  },
};
