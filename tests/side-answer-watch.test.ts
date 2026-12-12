/**
 * Side question watch: stock LearnHarness marks nothing busy while the answer to a side question
 * streams and sends no event until it is saved. The saved question tells sync that an answer is due.
 */
import { afterEach, describe, it, mock } from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { createSideAnswerWatch } from "../src/backend.ts";

const MAX_MS = 5 * 60_000;
const roots: string[] = [];
afterEach(() => {
	mock.timers.reset();
	for (const root of roots.splice(0)) fs.rmSync(root, { recursive: true, force: true });
});

type Message = { id: string; role: "user" | "assistant"; text: string; error?: string; stopped?: boolean };
const question = (id: string): Message => ({ id, role: "user", text: "Why does the determinant drop out?" });
const answer = (id: string, extra: Partial<Message> = {}): Message => ({ id, role: "assistant", text: "Because the rank is full.", ...extra });
const thread = (id: string, messages: Message[]) => ({ id, anchor: { messageId: "m2" }, open: true, messages });

function setup() {
	mock.timers.enable({ apis: ["setTimeout"] });
	const root = fs.mkdtempSync(path.join(os.tmpdir(), "lh-side-answer-"));
	roots.push(root);
	fs.mkdirSync(path.join(root, "chats"), { recursive: true });
	const watch = createSideAnswerWatch(root, MAX_MS);
	return {
		watch,
		saveChat(chatId: string, sideChats?: unknown[]) {
			fs.writeFileSync(path.join(root, "chats", `${chatId}.json`), JSON.stringify({ id: chatId, messages: [], ...(sideChats ? { sideChats } : {}) }));
		},
		deleteChat(chatId: string) { fs.rmSync(path.join(root, "chats", `${chatId}.json`)); },
	};
}

describe("createSideAnswerWatch", () => {
	it("runs from the saved question until the answer is saved, however long the stream is silent", () => {
		const x = setup();
		x.saveChat("c1", [thread("t1", [question("q1")])]);
		x.watch.changed("c1");
		assert.equal(x.watch.running(), true);

		mock.timers.tick(MAX_MS - 1_000);
		assert.equal(x.watch.running(), true, "no event comes while the answer streams");

		x.saveChat("c1", [thread("t1", [question("q1"), answer("a1")])]);
		x.watch.changed("c1");
		assert.equal(x.watch.running(), false, "ends at once when the answer is saved");
	});

	it("ends when the answer was stopped or failed, since the app saves that as the answer", () => {
		const x = setup();
		for (const closing of [answer("a1", { stopped: true }), answer("a1", { error: "The model call failed." })]) {
			x.saveChat("c1", [thread("t1", [question("q1")])]);
			x.watch.changed("c1");
			assert.equal(x.watch.running(), true);
			x.saveChat("c1", [thread("t1", [question("q1"), closing])]);
			assert.equal(x.watch.running(), false);
		}
	});

	it("ends when the chat is deleted", () => {
		const x = setup();
		x.saveChat("c1", [thread("t1", [question("q1")])]);
		x.watch.changed("c1");
		x.deleteChat("c1");
		assert.equal(x.watch.running(), false);
	});

	it("keeps waiting for any one of several questions, and ignores answered threads", () => {
		const x = setup();
		x.saveChat("c1", [thread("t1", [question("q1"), answer("a1")]), thread("t2", [question("q2")])]);
		x.watch.changed("c1");
		x.saveChat("c2", [thread("t3", [question("q3")])]);
		x.watch.changed("c2");
		assert.equal(x.watch.running(), true);
		x.saveChat("c1", [thread("t1", [question("q1"), answer("a1")]), thread("t2", [question("q2"), answer("a2")])]);
		assert.equal(x.watch.running(), true, "the other chat still waits");
		x.saveChat("c2", [thread("t3", [question("q3"), answer("a3")])]);
		assert.equal(x.watch.running(), false);
	});

	it("does not run when the learner only opens or closes a thread that has its answer", () => {
		const x = setup();
		x.saveChat("c1", [thread("t1", [question("q1"), answer("a1")])]);
		x.watch.changed("c1");
		assert.equal(x.watch.running(), false);
	});

	it("does not run for chats without side threads, and counts nothing without an event", () => {
		const x = setup();
		x.saveChat("c1");
		x.watch.changed("c1");
		assert.equal(x.watch.running(), false);
		x.saveChat("c2", [thread("t1", [question("q1")])]);
		assert.equal(x.watch.running(), false, "a question left unanswered by an earlier quit is not a running answer");
	});

	it("stops waiting for a question that stays unanswered, counted from the chat's last event", () => {
		const x = setup();
		x.saveChat("c1", [thread("t1", [question("q1")])]);
		x.watch.changed("c1");
		mock.timers.tick(MAX_MS - 1_000);
		x.watch.changed("c1");
		mock.timers.tick(MAX_MS - 1_000);
		assert.equal(x.watch.running(), true, "a new event starts the wait again");
		mock.timers.tick(1_000);
		assert.equal(x.watch.running(), false);
	});

	it("waits while the chat file cannot be read, and ignores ids that are not chat ids", () => {
		const x = setup();
		x.watch.changed("../chats/c1");
		x.watch.changed("");
		assert.equal(x.watch.running(), false);
		fs.writeFileSync(path.join(roots[0]!, "chats", "c1.json"), "{\"sideChats\": [");
		x.watch.changed("c1");
		assert.equal(x.watch.running(), true, "a half-written chat may be mid-save");
	});

	it("stops counting after dispose", () => {
		const x = setup();
		x.saveChat("c1", [thread("t1", [question("q1")])]);
		x.watch.changed("c1");
		x.watch.dispose();
		assert.equal(x.watch.running(), false);
	});
});
