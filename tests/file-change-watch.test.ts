/**
 * File change watch: other plugins save their own files (flashcards, plugin settings)
 * and send no app event, so sync compares file stats to find out.
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { createFileChangeWatch } from "../src/backend.ts";

type Stat = { mtimeMs: number; size: number } | null;

function fakeDisk(initial: Record<string, Stat>) {
	const disk = new Map<string, Stat>(Object.entries(initial));
	return {
		stat: (file: string): Stat => disk.get(file) ?? null,
		set(file: string, stat: Stat) { disk.set(file, stat); },
	};
}

describe("createFileChangeWatch", () => {
	it("reports nothing while no file changed, and counts the files at start as the baseline", () => {
		const disk = fakeDisk({ "cards.json": { mtimeMs: 10, size: 100 }, "settings.json": { mtimeMs: 20, size: 5 } });
		const watch = createFileChangeWatch(["cards.json", "settings.json"], disk.stat);
		assert.equal(watch.changed(), false);
		assert.equal(watch.changed(), false);
	});

	it("follows files that come and go, and ignores the ones sync wrote", () => {
		const disk = fakeDisk({ "notes/a.md": { mtimeMs: 1, size: 1 } });
		const names = ["notes/a.md"];
		const watch = createFileChangeWatch([], disk.stat, () => names);
		assert.equal(watch.changed(), false, "notes there at start are the baseline");

		names.push("notes/b.md");
		disk.set("notes/b.md", { mtimeMs: 2, size: 2 });
		assert.equal(watch.changed(), true, "new note");
		assert.equal(watch.changed(), false);

		names.push("notes/c.md");
		disk.set("notes/c.md", { mtimeMs: 3, size: 3 });
		watch.reset(["notes/c.md"]);
		assert.equal(watch.changed(), false, "a note sync pulled is not news");

		names.shift();
		disk.set("notes/a.md", null);
		assert.equal(watch.changed(), true, "removed note");
		assert.equal(watch.changed(), false);
	});

	it("reports one size change once", () => {
		const disk = fakeDisk({ "cards.json": { mtimeMs: 10, size: 100 } });
		const watch = createFileChangeWatch(["cards.json"], disk.stat);
		disk.set("cards.json", { mtimeMs: 10, size: 140 });
		assert.equal(watch.changed(), true);
		assert.equal(watch.changed(), false, "the same change is not reported twice");
	});

	it("reports one time change that keeps the size", () => {
		const disk = fakeDisk({ "cards.json": { mtimeMs: 10, size: 100 } });
		const watch = createFileChangeWatch(["cards.json"], disk.stat);
		disk.set("cards.json", { mtimeMs: 11, size: 100 });
		assert.equal(watch.changed(), true);
		assert.equal(watch.changed(), false);
	});

	it("reports each later change after the one before", () => {
		const disk = fakeDisk({ "cards.json": { mtimeMs: 10, size: 100 } });
		const watch = createFileChangeWatch(["cards.json"], disk.stat);
		disk.set("cards.json", { mtimeMs: 11, size: 120 });
		assert.equal(watch.changed(), true);
		disk.set("cards.json", { mtimeMs: 12, size: 130 });
		assert.equal(watch.changed(), true);
	});

	it("counts the file appearing or disappearing as change", () => {
		const disk = fakeDisk({ "settings.json": { mtimeMs: 20, size: 5 } });
		const watch = createFileChangeWatch(["cards.json", "settings.json"], disk.stat);
		disk.set("cards.json", { mtimeMs: 30, size: 1 });
		assert.equal(watch.changed(), true, "file appeared");
		assert.equal(watch.changed(), false);
		disk.set("cards.json", null);
		assert.equal(watch.changed(), true, "file disappeared");
		assert.equal(watch.changed(), false);
	});

	it("never reports files missing from the start that stay missing", () => {
		const disk = fakeDisk({});
		const watch = createFileChangeWatch(["cards.json"], disk.stat);
		assert.equal(watch.changed(), false);
	});

	it("reset makes the current state the baseline", () => {
		const disk = fakeDisk({ "cards.json": { mtimeMs: 10, size: 100 } });
		const watch = createFileChangeWatch(["cards.json"], disk.stat);
		disk.set("cards.json", { mtimeMs: 11, size: 120 });
		watch.reset();
		assert.equal(watch.changed(), false, "sync wrote this change itself");
		disk.set("cards.json", { mtimeMs: 12, size: 130 });
		assert.equal(watch.changed(), true, "later saves still count");
	});

	it("reset with paths refreshes only those files", () => {
		const disk = fakeDisk({ "cards.json": { mtimeMs: 10, size: 100 }, "settings.json": { mtimeMs: 20, size: 5 } });
		const watch = createFileChangeWatch(["cards.json", "settings.json"], disk.stat);
		disk.set("cards.json", { mtimeMs: 11, size: 120 });
		disk.set("settings.json", { mtimeMs: 21, size: 6 });
		watch.reset(["cards.json", "chats/other.json"]);
		assert.equal(watch.changed(), true, "the plugin saved settings.json on its own");
		assert.equal(watch.changed(), false);
	});

	it("treats stat errors as missing files, without throwing", () => {
		let broken = false;
		const watch = createFileChangeWatch(["cards.json"], () => {
			if (broken) throw new Error("EPERM");
			return { mtimeMs: 10, size: 100 };
		});
		broken = true;
		assert.equal(watch.changed(), true);
		assert.equal(watch.changed(), false);
	});
});
