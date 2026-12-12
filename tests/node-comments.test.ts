import { organizationCandidate } from "../plugins/personal/secretary/maintenance.ts";
import assert from "node:assert/strict";
import { test } from "node:test";
import { secretaryFixture } from "./secretary-fixture.ts";
import { NodeDirectory } from "../plugins/personal/node/directory.ts";
import { commentTool } from "../plugins/personal/node/tools.ts";
import { appendComment, commentsFor, commentPressure, commentLifetime } from "../plugins/personal/node/comment.ts";
import { resourceRef } from "../plugins/personal/input/state.ts";
import { summaryCandidate } from "../plugins/personal/secretary/summary.ts";
import { InputAttention } from "../plugins/personal/input/model.ts";
import { candidateVersion } from "../plugins/personal/weave/candidates.ts";

test("A peer Chief can comment without changing the subject, its placement, review version or workload", async t => {
  const f = await secretaryFixture(t);
  await f.aide.topics.ensure("peer");
  const peer = f.aide.topics.resource("peer")!;
  await f.resources.patchStatus(f.root(), { execution: { id: "live", startedAt: new Date().toISOString() } });
  const tool = commentTool(f.aide.personal.store, f.root, "domain");
  const draft = { uid: peer.metadata.uid, text: "Compare ownership", purpose: "move" as const };
  const result = await tool.execute("first", draft);
  assert.deepEqual(await tool.execute("first", draft), result);
  await assert.rejects(tool.execute("first", { ...draft, text: "Changed" }), /key reused/);
  await assert.rejects(tool.execute("second", { ...draft, uid: "absent" }), /unavailable/);
  const current = f.aide.topics.resource("peer")!;
  assert.deepEqual(current, peer);
  assert.equal(candidateVersion(current), candidateVersion(peer));
  assert.equal(f.aide.topics.inputStore.list().length, 0);
  const dir = new NodeDirectory(f.aide.personal.store, "domain", current);
  const first = dir.read(".");
  assert.ok("comments" in first && first.comments);
  assert.deepEqual(first.comments, commentsFor(f.aide.topics.resources, draft.uid));
  assert.equal("comments" in dir.read(".", 1), false);
  assert.equal("comments" in dir.stat("."), false);
  assert.equal("comments" in new NodeDirectory(f.aide.personal.store, "domain", f.root()).read("."), false);
});

test("Retention and independent role clocks preserve only recent feedback", async t => {
  const f = await secretaryFixture(t), store = f.aide.topics.resources, owner = resourceRef(f.root());
  const now = Date.now();
  for (let i = 0; i <= 20; i++) appendComment(store, owner, String(i),
    { text: String(i), author: { kind: "person" }, purpose: i % 2 ? "summary" : "move" }, new Date(now - 20 + i).toISOString());
  const comments = commentsFor(store, owner.uid, now);
  assert.equal(comments.length, 20);
  assert.equal(comments[0]!.text, "1");
  assert.equal(commentPressure(comments, comments[15]!.at, "summary", now)?.count, 2);
  assert.equal(commentPressure(comments, comments[19]!.at, "move", now), undefined);
  assert.equal(commentPressure(comments, undefined, "move", now)?.count, 10);
  assert.deepEqual(commentsFor(store, owner.uid, now + commentLifetime), []);
  assert.equal(await f.aide.comment({ kind: "Topic", id: "root", uid: "old" }, "stale", "key"), undefined);
});

test("Secretary weighs recent comments at the next eligible review and leaves no pending suggestion", async t => {
  const f = await secretaryFixture(t), gate = f.aide.topics.resource("gate")!;
  const interval = 900000, now = Date.now(), due = (Math.floor(now / interval) + 1) * interval;
  for (let i = 0; i < 3; i++) appendComment(f.aide.topics.resources, resourceRef(f.root()), String(i),
    { text: "Review constraints", purpose: "summary", author: { kind: "person" } }, new Date(now - i).toISOString());
  assert.equal((await summaryCandidate(f.context, gate, now, f.root())).candidate, undefined);
  const next = await summaryCandidate(f.context, gate, due, f.root());
  assert.equal(next.candidate?.attention, InputAttention.High);
  assert.equal(f.aide.topics.inputStore.list().length, 0);
  const request = await next.candidate!.dispatch();
  assert.equal(request?.spec.origin, "aide:summary");
  await f.resources.patchStatus(f.root(), { summaryReviewedAt: new Date(due).toISOString() });
  assert.equal((await summaryCandidate(f.context, f.aide.topics.resource("gate")!, due + interval, f.root())).candidate, undefined);
  assert.equal(commentsFor(f.aide.topics.resources, f.root().metadata.uid).length, 3);
});

test("Move comments rank an existing capacity review without creating one or resetting its cooldown", async t => {
  const f = await secretaryFixture(t);
  const policy = { ...f.policy, maxUnfiledInput: 1 };
  const input = await f.input("first");
  const store = f.aide.topics.resources;
  for (let i = 0; i < 3; i++) appendComment(store, resourceRef(input), String(i),
    { text: "Check the scope", author: { kind: "person" }, purpose: "move" });
  assert.equal(await organizationCandidate(f.context, f.root(), policy), undefined);
  await f.input("second");
  const candidate = await organizationCandidate(f.context, f.root(), policy);
  assert.equal(candidate?.attention, InputAttention.High);
  const review = await candidate!.dispatch();
  assert.equal(review?.spec.origin, "aide:organize");
  assert.match(review!.spec.text, /"count":3/);
  assert.ok(!review!.spec.text.includes("Check the scope"));
  appendComment(store, resourceRef(input), "follow", { text: "Consider the new evidence", author: { kind: "person" } });
  assert.equal(await (await organizationCandidate(f.context, f.root(), policy))?.dispatch(), undefined);
  assert.equal(f.aide.topics.inputStore.list().filter(i => i.spec.origin === "aide:organize").length, 1);
});
