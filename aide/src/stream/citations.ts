import type { StreamReference } from "@compforge/aide-plugin";

// Backtick spans, fenced examples and escaped brackets retain their literal spelling.
const token = /(^ {0,3})(`{3,}|~{3,})[^\n]*\n[\s\S]*?(?:^ {0,3}\2[ \t]*(?=\n|$)|(?![\s\S]))|(`+)[^`]*?\3|\\\[|\[ref_(-?\d+)\]/gm;

function mapMarkers(text: string, render: (index: number, marker: string) => string) {
  return text.replace(token, (match, _indent, _fence, _ticks, digits: string | undefined) =>
    digits === undefined ? match : render(Number(digits), match));
}

export function validateMarkers(text: string, count: number) {
  mapMarkers(text, (index, marker) => {
    if (index < 0 || index >= count || marker !== `[ref_${index}]`) throw new Error(`Unknown inline reference ${marker}; use the registered zero-based index`);
    return marker;
  });
}

export function evidenceUrl(ref: StreamReference) {
  return "/gate?" + new URLSearchParams({ evidence: ref.kind, uid: ref.uid, version: ref.version });
}

export function webCitationText(text: string, refs: readonly StreamReference[]) {
  return mapMarkers(text, (index, marker) => {
    const ref = refs[index];
    if (!ref) return marker;
    const label = String(index + 1).replace(/\d/g, n => "⁰¹²³⁴⁵⁶⁷⁸⁹"[Number(n)]!);
    return `[${label}](${evidenceUrl(ref)})`;
  });
}

export function plainCitationText(text: string, refs: readonly StreamReference[], privateUrl?: string) {
  const sources = new Map<number, string>();
  const body = mapMarkers(text, (index, marker) => {
    const ref = refs[index];
    if (!ref) return marker;
    sources.set(index, ref.kind + (privateUrl ? " " + new URL(evidenceUrl(ref), privateUrl).href : ""));
    return `[${index + 1}]`;
  });
  return sources.size ? body + "\n\n" + [...sources].map(([i, source]) => `[${i + 1}] ${source}`).join("\n") : body;
}
