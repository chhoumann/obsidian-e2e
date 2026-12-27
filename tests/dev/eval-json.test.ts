import { describe, expect, it } from "vite-plus/test";

import { DevEvalError } from "../../src/core/errors";
import {
  buildEvalJsonCode,
  createEvalJsonFrame,
  parseDevEvalOutput,
  parseEvalJsonEnvelope,
  runEvalJson,
} from "../../src/dev/eval-json";
import { frameEvalPayload } from "../helpers/create-exec-result";
import type { ObsidianDevHandle } from "../../src/core/types";

function stubDev(
  evalRaw: (code: string) => Promise<string> | string,
): Pick<ObsidianDevHandle, "evalRaw"> {
  return {
    async evalRaw(code) {
      return evalRaw(code);
    },
  };
}

// Executes the generated code in a real JS engine so the framed envelope the
// builder emits and the parser's extraction stay in lockstep.
describe("buildEvalJsonCode executed", () => {
  const evalGenerated = <T>(userCode: string): T => {
    const frame = createEvalJsonFrame();
    const raw = (0, eval)(buildEvalJsonCode(userCode, frame)) as string;
    return parseEvalJsonEnvelope<T>(raw, frame);
  };

  it("frames the success envelope and round-trips the value", () => {
    expect(evalGenerated("({ count: 2, items: [1, 2] })")).toEqual({ count: 2, items: [1, 2] });
  });

  it("frames the failure envelope thrown by the evaluated code", () => {
    let thrown: unknown;
    try {
      evalGenerated("(() => { throw new TypeError('nope'); })()");
    } catch (error) {
      thrown = error;
    }

    expect(thrown).toBeInstanceOf(DevEvalError);
    expect((thrown as DevEvalError).message).toBe("Failed to evaluate Obsidian code: nope");
  });

  it("keeps an own __proto__ key as data without touching any prototype", () => {
    const value = evalGenerated<{ savedFeeds: Record<string, unknown> }>(
      'JSON.parse(\'{"savedFeeds":{"__proto__":{"title":"__proto__"}}}\')',
    );

    expect(Object.getOwnPropertyDescriptor(value.savedFeeds, "__proto__")?.value).toEqual({
      title: "__proto__",
    });
    expect(Object.getPrototypeOf(value.savedFeeds)).toBe(Object.prototype);
    expect(({} as Record<string, unknown>).title).toBeUndefined();
  });
});

// Regression for https://github.com/chhoumann/obsidian-e2e/issues/18 on the
// synchronous path: plugin output on the shared eval channel must not corrupt
// the envelope.
describe("runEvalJson with plugin output on the eval channel", () => {
  it("parses the envelope surrounded by plugin log noise", async () => {
    const dev = stubDev((code) =>
      [
        "MetaEdit: (LOG) updating property",
        frameEvalPayload(code, JSON.stringify({ ok: true, value: 42 })),
        "MetaEdit: done",
      ].join("\n"),
    );

    await expect(runEvalJson(dev, "compute()")).resolves.toBe(42);
  });

  it("parses an error envelope surrounded by plugin log noise", async () => {
    const dev = stubDev((code) =>
      [
        "QuickAdd: (ERROR) something broke",
        frameEvalPayload(
          code,
          JSON.stringify({ ok: false, error: { message: "boom", name: "Error" } }),
        ),
      ].join("\n"),
    );

    await expect(runEvalJson(dev, "fail()")).rejects.toThrowError(
      "Failed to evaluate Obsidian code: boom",
    );
  });

  it("reports a clear error when the framed envelope is missing entirely", async () => {
    const dev = stubDev(() => "MetaEdit: only log output, no envelope");

    await expect(runEvalJson(dev, "compute()")).rejects.toThrowError(
      /did not contain the framed JSON result envelope/,
    );
  });
});

// Obsidian logs each CLI command with its arguments, so for evalJson the line
// also holds the generated code and its frame markers.
describe("eval output with Obsidian's own CLI log lines", () => {
  const received = (code: string) =>
    `Received CLI command ${JSON.stringify(["eval", `code=${code}`])}`;
  const layouts: Array<[string, (log: string, result: string) => string[]]> = [
    ["before", (log, result) => [log, result]],
    ["after", (log, result) => [result, log]],
    ["before and after", (log, result) => [log, log, result, log, log]],
  ];

  it.each(layouts)("evalJson reads a result with log lines %s it", async (_, layout) => {
    const dev = stubDev((code) =>
      layout(received(code), `=> ${String((0, eval)(code))}`).join("\n"),
    );

    await expect(runEvalJson(dev, "({ text: 'a\\nb', list: [1] })")).resolves.toEqual({
      list: [1],
      text: "a\nb",
    });
    await expect(runEvalJson(dev, "missing()")).rejects.toThrowError(DevEvalError);
  });

  it("eval reads a result with log lines before it", () => {
    const parse = (result: string) => parseDevEvalOutput(`${received("1")}\n${result}`);

    expect(parse("=> 42")).toBe(42);
    expect(parse('=> {\n  "a": 1\n}')).toEqual({ a: 1 });
    expect(parse("=> first\n=> second")).toBe("first\n=> second");
    expect(parse("=> ")).toBe("");
    expect(parse("Error: boom")).toBe("Error: boom");
  });

  it.each(["Received CLI command foo", "first line\nReceived CLI command foo"])(
    "eval keeps a value that ends like a log line: %j",
    (value) => {
      expect(parseDevEvalOutput(`=> ${value}`)).toBe(value);
      expect(parseDevEvalOutput(`${received("1")}\n=> ${value}`)).toBe(value);
    },
  );

  it("eval skips what a plugin logged before the result", () => {
    expect(parseDevEvalOutput("QuickAdd: (LOG) ready\n=> 42")).toBe(42);
  });

  it("fails with the raw output when only log lines arrive, without evaluating again", async () => {
    let evaluations = 0;
    const dev = stubDev((code) => {
      evaluations += 1;
      return received(code);
    });

    await expect(runEvalJson(dev, "mutate()")).rejects.toThrowError(
      /did not contain the framed JSON result envelope. Raw output: Received CLI command/,
    );
    expect(evaluations).toBe(1);
    expect(() => parseDevEvalOutput(received("mutate()"))).toThrowError(
      /did not contain a result.*Raw output: Received CLI command/,
    );
    expect(() => parseDevEvalOutput("")).toThrowError(/did not contain a result/);
  });
});
