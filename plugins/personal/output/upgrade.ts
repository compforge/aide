import { setImmediate as yieldToHost } from "node:timers/promises";
import type { Stream } from "@compforge/aide-plugin";
import { AGENT_STREAM_PROTOCOL, readAgentStream } from "../../../src/stream/agent.ts";
import { OUTPUT_TYPE, type Output } from "./model.ts";
import type { OutputStore } from "./store.ts";
import { outputFilePreview, outputPreviewAnnotation } from "./view.ts";

/** @spec Freeze a visible preview once. Later Stream appends and delivery updates preserve the indexed path. */
export async function upgradeOutputPreviews(store: OutputStore, signal?: AbortSignal) {
  const batch = store.storage.db.prepare(`SELECT key FROM resources WHERE scope='personal' AND kind='aide.dev/Output'
    AND key>? AND json_extract(data,'$.object.apiVersion')=? AND json_extract(data,'$.object.metadata.deletionTimestamp') IS NULL
    AND json_extract(data,'$.object.metadata.annotations."${outputPreviewAnnotation}"') IS NULL ORDER BY key LIMIT 32`);
  let after = "", count = 0;
  for (;;) {
    signal?.throwIfAborted();
    const rows = batch.all(after, OUTPUT_TYPE.apiVersion);
    if (!rows.length) return count;
    store.storage.transaction(() => {
      for (const row of rows) {
        after = String(row.key);
        const output = store.storage.read(after)!.object as Output;
        const ref = output.status.delivery?.stream ?? output.spec.stream;
        const stream = store.storage.read(store.resources.key(ref, ref.name, ref.namespace))?.object as Stream | undefined;
        const readable = stream?.metadata.uid === ref.uid && !stream.metadata.deletionTimestamp && stream.spec.protocol === AGENT_STREAM_PROTOCOL;
        const text = readable ? readAgentStream(store.streams.reader(ref)).text : "";
        store.resources.patchMetadata(OUTPUT_TYPE, output.metadata.name, {
          annotations: { [outputPreviewAnnotation]: outputFilePreview(text, output.spec.topicId) },
        }, { namespace: output.metadata.namespace });
        count++;
      }
    });
    await yieldToHost(undefined, { signal });
  }
}
