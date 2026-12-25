import { describe, expect, test } from "vite-plus/test";

import { WaitForTimeoutError } from "../../src/core/errors";
import { waitForValue } from "../../src/core/wait";

describe("waitForValue", () => {
  test("cancels a pending observation without waiting for the probe to resolve", async () => {
    const controller = new AbortController();
    const options = { signal: controller.signal, timeoutMs: 100 };
    const pending = waitForValue(() => new Promise<boolean>(() => {}), options);
    controller.abort(new Error("stop observing"));
    await expect(pending).rejects.toThrow("stop observing");
  }, 1000);

  test("returns the first resolved value", async () => {
    let attempts = 0;

    const result = await waitForValue(async () => {
      attempts += 1;
      return attempts > 2 ? "ready" : undefined;
    });

    expect(result).toBe("ready");
  });

  test("pauses between attempts when the caller sets no interval", async () => {
    let attempts = 0;
    const sleeps: number[] = [];

    await waitForValue(() => ++attempts > 3, {
      sleep: async (ms) => {
        sleeps.push(ms);
      },
    });

    expect(sleeps).toEqual([100, 100, 100]);
  });

  test("throws a timeout error with context", async () => {
    await expect(
      waitForValue(async () => false, {
        intervalMs: 10,
        message: "a useful condition",
        timeoutMs: 30,
      }),
    ).rejects.toBeInstanceOf(WaitForTimeoutError);
  });

  test("passes remaining budget to each attempt and clamps sleep to the deadline", async () => {
    let clock = 100;
    const seenRemaining: number[] = [];
    const sleeps: number[] = [];

    await expect(
      waitForValue(
        ({ remainingMs }) => {
          seenRemaining.push(remainingMs);
          clock += 350;
          return false;
        },
        {
          intervalMs: 500,
          now: () => clock,
          sleep: async (ms) => {
            sleeps.push(ms);
            clock += ms;
          },
          timeoutMs: 1_000,
        },
      ),
    ).rejects.toBeInstanceOf(WaitForTimeoutError);

    expect(seenRemaining).toEqual([1_000, 150]);
    expect(sleeps).toEqual([500]);
  });

  test("propagates errors immediately when catchErrors is false", async () => {
    let attempts = 0;

    await expect(
      waitForValue(
        () => {
          attempts += 1;
          throw new Error("fatal probe failure");
        },
        {
          catchErrors: false,
          intervalMs: 10,
          timeoutMs: 1_000,
        },
      ),
    ).rejects.toThrow("fatal probe failure");

    expect(attempts).toBe(1);
  });
});
