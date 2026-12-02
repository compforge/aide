import type { GateParticipant } from "../../../plugins/personal/topic/participants.ts";
import { byId, element } from "../shared/dom.ts";
import { request } from "../shared/http.ts";
import { roleIcon } from "../shared/role-icon.ts";

/** @spec Editing the selected prefix releases its binding to the Topic UID. */
export function mountMentions(signal: AbortSignal) {
  const input = byId<HTMLTextAreaElement>("input"), list = byId("mention-list");
  let roles: GateParticipant[] = [], matches: GateParticipant[] = [];
  let selected: GateParticipant | undefined, active = 0, generation = 0;

  function close() {
    generation++; list.hidden = true;
    input.removeAttribute("aria-activedescendant");
  }
  function choose(role: GateParticipant) {
    input.setRangeText("@" + role.name + " ", 0, input.selectionEnd, "end");
    selected = role;
    close(); input.focus();
  }
  function highlight() {
    for (const [index, option] of Array.from(list.children).entries()) {
      option.setAttribute("aria-selected", String(index === active));
    }
    const option = list.querySelector('[aria-selected="true"][role="option"]');
    if (option) {
      input.setAttribute("aria-activedescendant", option.id);
      option.scrollIntoView({ block: "nearest" });
    } else input.removeAttribute("aria-activedescendant");
  }
  function matchingRoles(term: string) {
    return roles.filter(role => [role.name, role.id].some(s => s.toLowerCase().includes(term)));
  }
  function render() {
    const term = input.value.slice(1, input.selectionEnd).toLowerCase();
    matches = matchingRoles(term);
    // Once the first mention is followed by prose, Enter returns to normal submission.
    if (!matches.length && /[\s，,:：]/u.test(term)) { close(); return; }
    active = 0;
    list.replaceChildren(...matches.map((role, index) => {
      const option = element("div");
      option.id = "gate-role-" + index;
      option.setAttribute("role", "option");
      option.append(roleIcon(role.id === "gate" ? "gate" : role.uid), element("span", role.name));
      if (role.id !== "gate") option.append(element("small", matches.some(other => other !== role && other.name === role.name) ? role.id : "Chief"));
      option.addEventListener("mousedown", e => e.preventDefault());
      option.addEventListener("click", () => choose(role));
      return option;
    }));
    if (!matches.length) list.append(element("span", "没有匹配的角色"));
    highlight();
  }
  async function update() {
    if (selected && !input.value.startsWith("@" + selected.name + " ")) selected = undefined;
    const prefix = input.value.slice(0, input.selectionEnd);
    if (selected || !/^@[^@\n]*$/u.test(prefix) || input.selectionStart !== input.selectionEnd ||
        (input.value.slice(input.selectionEnd) && !/^\s/u.test(input.value.slice(input.selectionEnd)))) { close(); return; }
    const term = prefix.slice(1).toLowerCase();
    if (roles.length && /[\s，,:：]/u.test(term) && !matchingRoles(term).length) { close(); return; }
    if (!list.hidden) { if (roles.length) render(); return; }
    roles = []; list.hidden = false; active = 0; matches = [];
    const revision = ++generation;
    list.replaceChildren(element("span", "加载角色…"));
    try {
      const result = await request<GateParticipant[]>("/gate/participants", { signal });
      if (revision !== generation) return;
      roles = result; render();
    } catch {
      if (revision === generation) { matches = []; list.replaceChildren(element("span", "角色列表加载失败")); }
    }
  }
  input.addEventListener("input", event => { if (!(event as InputEvent).isComposing) void update(); }, { signal });
  input.addEventListener("compositionend", () => void update(), { signal });
  input.addEventListener("blur", close, { signal });
  input.addEventListener("click", () => void update(), { signal });
  input.addEventListener("keydown", event => {
    if (list.hidden || event.isComposing || event.keyCode === 229) return;
    if (event.key === "Escape") { event.preventDefault(); close(); return; }
    if (event.key === "Enter" && !event.shiftKey) {
      event.preventDefault(); if (matches[active]) choose(matches[active]!); else close(); return;
    }
    if (matches.length && (event.key === "ArrowDown" || event.key === "ArrowUp")) {
      event.preventDefault();
      active = (active + (event.key === "ArrowDown" ? 1 : -1) + matches.length) % matches.length;
      highlight();
    } else if (["ArrowLeft", "ArrowRight", "Home", "End"].includes(event.key)) close();
  }, { signal });
  return () => selected && input.value.startsWith("@" + selected.name + " ") ? selected.uid : undefined;
}
