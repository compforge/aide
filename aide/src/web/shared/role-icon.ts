import { iconFor } from "../../../../packages/plugin/src/icon.ts";

/** Role identity survives Topic renames and is shared by mentions and authors. */
export function roleIcon(key: string) {
  const ns = "http://www.w3.org/2000/svg";
  const svg = document.createElementNS(ns, "svg");
  svg.setAttribute("viewBox", "0 0 24 24");
  svg.setAttribute("aria-hidden", "true");
  svg.classList.add("role-icon");
  const hash = Array.from(key).reduce((n, c) => (Math.imul(n, 31) + c.charCodeAt(0)) >>> 0, 0);
  svg.style.color = `hsl(${hash % 360} 46% 33%)`;
  const path = document.createElementNS(ns, "path");
  path.setAttribute("d", iconFor("participant:" + key));
  svg.append(path);
  return svg;
}
