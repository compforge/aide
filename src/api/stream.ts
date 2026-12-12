import type { ServerResponse } from "node:http";
import type { Logger } from "pino";
import type { WebQueries } from "./service.ts";
import { encodeSse, PatchEmitter, type PatchEvent } from "@compforge/agentue/ui";
import { topicView, type TopicView } from "../channel/view.ts";

/**
 * @spec AgentUE owns patch semantics; Aide selects the topic's renderable state.
 * @why Removed/reordered blocks require a replacement start because AgentUE has no delete operation.
 * @link docs/channel/web.md
 */
export function topicPatches(emitter: PatchEmitter, previous: TopicView | undefined, next: TopicView): PatchEvent[] {
  if (!previous || previous.meta.topic_uid !== next.meta.topic_uid || previous.blocks.some((block, index) => next.blocks[index]?.id !== block.id)) return [emitter.start(next)];
  const events: PatchEvent[] = [];
  if (JSON.stringify(previous.meta.before) !== JSON.stringify(next.meta.before)) {
    events.push(emitter.metaSet("meta.before", { before: next.meta.before }));
  }
  if (JSON.stringify(previous.meta.activity) !== JSON.stringify(next.meta.activity)) {
    events.push(emitter.metaSet("meta.activity", { activity: next.meta.activity }));
  }
  next.blocks.forEach((block, index) => {
    const old = previous.blocks[index];
    if (JSON.stringify(old) === JSON.stringify(block)) return;
    if (old && block.content.startsWith(old.content) && JSON.stringify(old) === JSON.stringify({ ...block, content: old.content })) {
      events.push(emitter.blockAppend({ id: block.id, type: block.type, content: block.content.slice(old.content.length) }));
    } else events.push(emitter.blockSet(block));
  });
  return events;
}

type Subscriber = (view?: TopicView) => void;

/** @spec One projection per subscribed Topic. Each connection owns its patch sequence and backpressure.
 * @why Resource revisions cover deletions and missed hints without rebuilding idle transcripts.
 * @link docs/channel/web.md#实时进展与历史
 */
export function topicStreams(aide: WebQueries, log: Logger) {
  const active = new Map<string, ReturnType<typeof watch>>();
  const storage = aide.topics.resources.storage;
  function watch(topicId: string) {
    const subscribers = new Set<Subscriber>();
    let timer: ReturnType<typeof setTimeout> | undefined;
    let revision = -1;
    const dependencies = new Set<string>();
    const currentRevision = () => Number(storage.db.prepare(`SELECT sum(revision) AS revision FROM resource_revisions
      WHERE scope='personal' AND kind IN ('Topic','Input','Output','Stream')`).get()!.revision);
    function read() {
      const started = performance.now();
      const view = storage.transaction(() => {
        revision = currentRevision();
        dependencies.clear();
        return topicView(aide, topicId, undefined, { summaries: true, process: false }, dependencies);
      });
      const queryMs = Math.round(performance.now() - started);
      const attributes = { topicId, queryMs, blocks: view.blocks.length, subscribers: subscribers.size };
      if (queryMs >= 100) log.warn(attributes, "Slow Web dialogue projection");
      else log.debug(attributes, "Web dialogue projected");
      return view;
    }
    const schedule = (changed?: readonly string[]) => {
      if (timer || (changed && !changed.some(uid => dependencies.has(uid)))) return;
      timer = setTimeout(() => {
        timer = undefined;
        try {
          current = read();
          for (const update of subscribers) update(current);
        } catch (err) {
          log.error({ err, topicId }, "Web topic stream failed");
          for (const update of subscribers) update();
        }
      }, 100);
    };
    let current = read();
    const unsubscribe = aide.subscribe(schedule);
    const check = setInterval(() => {
      try { if (revision !== currentRevision()) schedule(); }
      catch (err) { log.warn({ err, topicId }, "Web revision check failed"); schedule(); }
    }, 10_000);
    return {
      snapshot() {
        if (subscribers.size && (timer || revision !== currentRevision())) {
          clearTimeout(timer);
          timer = undefined;
          current = read();
          for (const update of subscribers) update(current);
        }
        return current;
      },
      add(update: Subscriber) {
        subscribers.add(update);
        return () => {
          subscribers.delete(update);
          if (subscribers.size) return;
          clearTimeout(timer);
          clearInterval(check);
          unsubscribe();
          active.delete(topicId);
        };
      },
    };
  }
  return (response: ServerResponse, topicId: string) => {
    const feed = active.get(topicId) ?? watch(topicId);
    active.set(topicId, feed);
    const initial = feed.snapshot();
    response.writeHead(200, { "content-type": "text/event-stream; charset=utf-8", "cache-control": "no-cache", "x-accel-buffering": "no" });
    const emitter = new PatchEmitter();
    let previous = initial, latest = initial;
    let closed = false, blocked = false;
    const finish = (error?: PatchEvent) => {
      if (closed) return;
      closed = true;
      response.end((error ? encodeSse(error) : "") + encodeSse(emitter.end()));
    };
    const flush = () => {
      if (closed || blocked || latest === previous) return;
      const events = topicPatches(emitter, previous, latest);
      previous = latest;
      if (events.length) blocked = !response.write(events.map(event => encodeSse(event)).join(""));
    };
    const unsubscribe = feed.add(view => {
      if (!view) return finish(emitter.error("view_failed", "无法更新对话进展，请重新连接。"));
      latest = view;
      flush();
    });
    const heartbeat = setInterval(() => { if (!closed && !blocked) blocked = !response.write(encodeSse(emitter.ping())); }, 15_000);
    const lifetime = setTimeout(() => finish(), 5 * 60_000);
    response.on("drain", () => { blocked = false; flush(); });
    response.on("close", () => {
      closed = true;
      clearTimeout(lifetime);
      clearInterval(heartbeat);
      unsubscribe();
    });
    blocked = !response.write(encodeSse(emitter.start(initial)));
  };
}
