// Count Unicode code points consistently across JSON Schema, Host and Web.
export const commentLength = 100;
export function commentPreview(text: string) {
  const chars = Array.from(text);
  return chars.length > commentLength ? chars.slice(0, commentLength).join("") + "…" : text;
}
