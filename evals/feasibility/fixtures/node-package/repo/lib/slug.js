// Synthetic fixture for mt#5471. The bug is deliberate.
export function slug(text) {
  return text.trim().toLowerCase().replace(/\s/, "-");
}
