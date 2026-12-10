import type { Output } from "../output/model.ts";
import type { OutputStore } from "../output/store.ts";
import { replacementMail, mailView } from "./writer.ts";
export function refusalMail(store: OutputStore, output: Output, reason: string) {
  return replacementMail(store, output, "disclosure", `原计划发送至：${JSON.stringify(output.spec.target)}\n未发送原因：${reason}\n\n原文：\n${mailView(store, output).text}`);
}
