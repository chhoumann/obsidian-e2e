import { describe, expect, test } from "vite-plus/test";

import { TeardownStack } from "../../src/fixtures/teardown-stack";

describe("TeardownStack", () => {
  test("drains registered steps in strict LIFO order and is idempotent on repeat runs", async () => {
    const stack = new TeardownStack();
    const order: string[] = [];

    stack.add(() => {
      order.push("first");
    });
    stack.add(async () => {
      order.push("second");
    });
    stack.add(() => {
      order.push("third");
    });

    expect(stack.size).toBe(3);
    await stack.run();
    expect(order).toEqual(["third", "second", "first"]);
    expect(stack.size).toBe(0);

    // Second run is a no-op once drained.
    await stack.run();
    expect(order).toEqual(["third", "second", "first"]);
  });

  test("runs every remaining step when earlier steps fail and aggregates all errors", async () => {
    const stack = new TeardownStack();
    const order: string[] = [];
    const seenByHook: unknown[] = [];

    stack.add(() => {
      order.push("lock-release");
    });
    stack.add(
      () => {
        order.push("restore-files");
        throw new Error("restoreAll boom");
      },
      {
        label: "restore",
        onError: (error) => seenByHook.push(error),
      },
    );
    stack.add(() => {
      order.push("plugin-disable");
      throw new Error("disable boom");
    });

    const thrown = await stack.run({ aggregateMessage: "custom aggregate" }).catch((e) => e);

    expect(order).toEqual(["plugin-disable", "restore-files", "lock-release"]);
    expect(thrown).toBeInstanceOf(AggregateError);
    expect((thrown as AggregateError).message).toBe("custom aggregate");
    expect((thrown as AggregateError).errors.map((e) => (e as Error).message)).toEqual([
      "disable boom",
      "restoreAll boom",
    ]);
    expect(seenByHook).toHaveLength(1);
  });

  test("preserves priorError alongside teardown failures without swallowing either", async () => {
    const stack = new TeardownStack();
    const testFailure = new Error("test assertion failed");
    const restoreFailure = new Error("restoreAll failed");

    stack.add(() => {
      throw restoreFailure;
    });

    const thrown = await stack.run({ priorError: { error: testFailure } }).catch((e) => e);

    expect(thrown).toBeInstanceOf(AggregateError);
    expect((thrown as AggregateError).errors).toEqual([testFailure, restoreFailure]);
  });

  test("rethrows a single priorError (including undefined) when all teardown steps succeed", async () => {
    const stack = new TeardownStack();
    let ran = false;
    stack.add(() => {
      ran = true;
    });

    const outcome = await stack.run({ priorError: { error: undefined } }).then(
      () => "resolved",
      (reason) => ({ rejected: true, reason }),
    );

    expect(ran).toBe(true);
    expect(outcome).toEqual({ rejected: true, reason: undefined });
  });
});
