/**
 * Quiet-moment scheduler: stock LearnHarness gives plugins no idle hook, so sync
 * runs once app events stop for one delay, and retries while it answers "retry".
 */
import { describe, it, mock } from "node:test";
import assert from "node:assert/strict";
import { createQuietScheduler } from "../src/backend.ts";

const flush = () => new Promise<void>((resolve) => setImmediate(resolve));

describe("createQuietScheduler", () => {
	it("runs once after the last poke, then retries until done, and stops on dispose", async () => {
		mock.timers.enable({ apis: ["setTimeout"] });
		try {
			const answers: Array<"done" | "retry"> = ["retry", "retry", "done"];
			let runs = 0;
			const quiet = createQuietScheduler(15_000, async () => { runs++; return answers.shift() ?? "done"; });

			quiet.poke();
			mock.timers.tick(10_000);
			quiet.poke(); // new event: quiet window starts over
			mock.timers.tick(10_000);
			assert.equal(runs, 0, "no run while events keep coming");
			mock.timers.tick(5_000);
			await flush();
			assert.equal(runs, 1, "runs after 15 s without events");

			mock.timers.tick(15_000);
			await flush();
			assert.equal(runs, 2, "retries after busy or deferred");
			mock.timers.tick(15_000);
			await flush();
			assert.equal(runs, 3);
			mock.timers.tick(60_000);
			await flush();
			assert.equal(runs, 3, "stops once done");

			quiet.poke();
			quiet.dispose();
			mock.timers.tick(60_000);
			await flush();
			assert.equal(runs, 3, "nothing runs after dispose");
		} finally {
			mock.timers.reset();
		}
	});
});
