/** The wrappers are imported as text, so rendering reads nothing from disk. */
declare module "*.sh" {
  const text: string;
  export default text;
}
