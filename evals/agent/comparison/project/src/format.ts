/** VALUE with spaces in front, WIDTH characters wide at least. */
export function padLeft(value: string, width: number): string {
  return value.length >= width ? value : " ".repeat(width - value.length) + value;
}

/** VALUE cut to WIDTH characters, the last of them an ellipsis when something was cut. */
export function truncate(value: string, width: number): string {
  return value.length <= width ? value : `${value.slice(0, Math.max(0, width - 1))}…`;
}
