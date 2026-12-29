import { execFileSync } from "node:child_process";
import { getEventListeners } from "node:events";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { runInNewContext } from "node:vm";

import { afterEach, describe, expect, onTestFinished, test, vi } from "vite-plus/test";

import { parseCaptureArgs, runCaptureCli } from "../../src/capture/cli";
import {
  captureLaunchCommand,
  prepareCaptureProfile,
  resolveCaptureProfile,
  runCaptureInstance,
} from "../../src/capture/launch";
import {
  captureScreenshot,
  connectCapture,
  pngSize,
  prepareCapture,
  typeText,
} from "../../src/capture/page";
import { buildConcatList, encoderArgs, startRecording } from "../../src/capture/record";
import { CdpClient, type CdpSocket } from "../../src/runner/android/cdp";
import { linuxCliSocket, waylandSocket } from "../helpers/cli-socket";
import { cleanupTempDirectories, createTempDir } from "../helpers/create-temp-dir";
import { installX11GrabStandIn } from "../helpers/fake-x11grab";
import { installXvfbStandIns } from "../helpers/fake-xvfb";

const tempDirectories: string[] = [];
afterEach(async () => {
  await cleanupTempDirectories(tempDirectories);
});

/** A fake page: `respond(method, params)` scripts replies; `emit` pushes CDP events. */
async function fakeClient(
  respond: (method: string, params: Record<string, unknown>) => Record<string, unknown>,
) {
  let listener: (data: string) => void = () => {};
  let closeListener: () => void = () => {};
  const sent: Array<{ method: string; params: Record<string, unknown> }> = [];
  const socket: CdpSocket = {
    send: (data) => {
      const message = JSON.parse(data) as {
        id: number;
        method: string;
        params: Record<string, unknown>;
      };
      sent.push(message);
      queueMicrotask(() =>
        listener(JSON.stringify({ id: message.id, ...respond(message.method, message.params) })),
      );
    },
    close: () => {},
    onMessage: (l) => {
      listener = l;
    },
    onClose: (l) => {
      closeListener = l;
    },
  };
  const client = await CdpClient.connect(9333, {
    fetchJson: () => Promise.resolve([{ type: "page", webSocketDebuggerUrl: "ws://fake" }]),
    connect: () => Promise.resolve(socket),
  });
  return {
    client,
    sent,
    emit: (method: string, params: Record<string, unknown>) =>
      listener(JSON.stringify({ method, params })),
    drop: () => closeListener(),
  };
}

function pngHeader(width: number, height: number): string {
  const buffer = Buffer.alloc(33);
  Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]).copy(buffer, 0);
  buffer.writeUInt32BE(13, 8);
  buffer.write("IHDR", 12, "ascii");
  buffer.writeUInt32BE(width, 16);
  buffer.writeUInt32BE(height, 20);
  return buffer.toString("base64");
}

const expr = (params: Record<string, unknown>) =>
  typeof params.expression === "string" ? params.expression : "";
const value = (v: unknown) => ({ result: { result: { value: v } } });

describe("capture args", () => {
  test("flags anywhere before --, positionals kept, numbers parsed", () => {
    const parsed = parseCaptureArgs(["out.webm", "--fps", "12", "--cursor", "--", "a.sh", "--x"], {
      numbers: ["fps"],
      booleans: ["cursor"],
    });
    expect(parsed).toEqual({
      flags: { fps: 12, cursor: true },
      positionals: ["out.webm"],
      command: ["a.sh", "--x"],
    });
  });

  test("rejects unknown flags and non-numeric numbers", () => {
    expect(() => parseCaptureArgs(["--nope"], {})).toThrow(/Unknown option: --nope/);
    expect(() => parseCaptureArgs(["--fps", "x"], { numbers: ["fps"] })).toThrow(/number/);
  });

  test("record without a command fails before touching CDP", async () => {
    await expect(runCaptureCli(["record", "out.webm"], { stdout: () => {} })).rejects.toThrow(
      /needs a command after --/,
    );
  });

  test("`--` escapes dash-leading positional text outside launch/record", async () => {
    // Usage validation passes (1 positional), then fails only on the missing CDP endpoint.
    await expect(
      runCaptureCli(["type", "--port", "1", "--timeout", "1", "--", "--foo"], {
        stdout: () => {},
      }),
    ).rejects.toThrow(/did not become ready/);
  });

  test("help and unknown subcommand", async () => {
    const out: string[] = [];
    expect(await runCaptureCli(["--help"], { stdout: (t) => out.push(t) })).toBe(0);
    expect(out.join("")).toContain("capture <command>");
    expect(await runCaptureCli(["bogus"], { stderr: () => {} })).toBe(1);
  });
});

describe("capture launch", () => {
  test("linux without DISPLAY gets a private display with CDP, DPR and a private profile", () => {
    const options = { vaultPath: "/v/Demo", platform: "linux" as const, env: {}, scale: 2 };
    const profile = resolveCaptureProfile(options);
    expect(profile.home).toBe("/tmp/obsidian-e2e-capture-9333/home");
    const command = captureLaunchCommand(options, profile);
    expect(command.xvfb).toEqual({ dir: profile.home, screen: "3840x3200x24" });
    expect(command.file).toBe("/opt/Obsidian/obsidian");
    expect(command.args).toContain("--mute-audio");
    expect(command.args).toContain("--remote-debugging-port=9333");
    expect(command.args).toContain("--force-device-scale-factor=2");
    expect(command.args).toContain(`--user-data-dir=${profile.home}/.config/obsidian`);
    expect(command.env.HOME).toBe(profile.home);
    expect(command.env.OBSIDIAN_E2E_CAPTURE_XVFB).toBe("1");
    const wayland = {
      ...options,
      env: { WAYLAND_DISPLAY: "wayland-0", XDG_SESSION_TYPE: "wayland" },
    };
    const underXvfb = captureLaunchCommand(wayland, resolveCaptureProfile(wayland));
    expect(underXvfb.xvfb).toBeDefined();
    expect(underXvfb.env.WAYLAND_DISPLAY).toBeUndefined();
    expect(underXvfb.env.XDG_SESSION_TYPE).toBe("x11");
  });

  async function prepareOnStandIns(app?: { exitCode: number }) {
    const standIns = await installXvfbStandIns(app);
    const dir = await createTempDir(tempDirectories, "capture-xvfb-");
    const vaultPath = path.join(dir, "vault");
    await fs.mkdir(vaultPath);
    const options = {
      vaultPath,
      root: path.join(dir, "capture root"),
      platform: "linux" as const,
      obsidianApp: path.relative(process.cwd(), standIns.app),
      env: { PATH: standIns.path },
    };
    const profile = await prepareCaptureProfile(options);
    return { ...standIns, profile, command: captureLaunchCommand(options, profile) };
  }

  test("the private display ends with the app, whose exit code is returned", async () => {
    const { command, displays, launches, profile } = await prepareOnStandIns({ exitCode: 3 });
    const logs: string[] = [];

    expect(await runCaptureInstance(command, (line) => logs.push(line))).toBe(3);

    const [launch] = await launches();
    expect(launch?.display).toBe(":0");
    expect(launch?.xauthority).toBe(path.join(profile.home, "Xauthority"));
    expect(launch?.cwd).toBe(await fs.realpath(process.cwd()));
    expect(launch?.args).toContain(`--user-data-dir=${profile.userDataPath}`);
    await vi.waitFor(async () => expect(await displays()).toEqual([]));
    expect(logs).toEqual([]);
  });

  test("a lost private display ends the app and says so", async () => {
    const { command, displays, isRunning, launches } = await prepareOnStandIns();
    const logs: string[] = [];
    const result = runCaptureInstance(command, (line) => logs.push(line));
    const launch = await vi.waitUntil(async () => (await launches())[0], { timeout: 5_000 });

    process.kill((await displays())[0]!.pid, "SIGKILL");

    expect(await result).toBe(1);
    expect(logs).toEqual([
      expect.stringMatching(/^Lost the private display :0: Xvfb was killed by SIGKILL\. Logs: /),
    ]);
    await vi.waitUntil(() => !isRunning(launch.pid), { timeout: 5_000 });
  });

  test("linux keeps the capture instance's CLI socket in its private HOME", () => {
    for (const display of [undefined, ":0"]) {
      const options = {
        vaultPath: "/v/Demo",
        platform: "linux" as const,
        env: { DISPLAY: display, XDG_RUNTIME_DIR: "/run/user/1000" },
      };
      const profile = resolveCaptureProfile(options);
      expect(linuxCliSocket(captureLaunchCommand(options, profile).env)).toBe(
        path.join(profile.home, ".obsidian-cli.sock"),
      );
    }
  });

  test("--no-xvfb on Linux Wayland reaches the session compositor and a private CLI socket", () => {
    for (const session of [{ WAYLAND_DISPLAY: "wayland-0" }, { XDG_SESSION_TYPE: "wayland" }]) {
      const options = {
        vaultPath: "/v/Demo",
        platform: "linux" as const,
        xvfb: false,
        extraArgs: ["--ozone-platform=wayland"],
        env: { ...session, XDG_RUNTIME_DIR: "/run/user/1000" },
      };
      const profile = resolveCaptureProfile(options);
      const command = captureLaunchCommand(options, profile);
      expect(command.file).toBe("/opt/Obsidian/obsidian");
      expect(waylandSocket(command.env)).toBe("/run/user/1000/wayland-0");
      expect(linuxCliSocket(command.env)).toBe(path.join(profile.home, ".obsidian-cli.sock"));
    }
  });

  test("an existing DISPLAY or macOS runs the app directly", () => {
    const linux = { vaultPath: "/v/D", platform: "linux" as const, env: { DISPLAY: ":0" } };
    const direct = captureLaunchCommand(linux, resolveCaptureProfile(linux));
    expect(direct.file).toBe("/opt/Obsidian/obsidian");
    expect(direct.env.DISPLAY).toBe(":0");
    expect(direct.xvfb).toBeUndefined();
    const mac = { vaultPath: "/v/D", platform: "darwin" as const, env: {}, cdpPort: 9444 };
    const command = captureLaunchCommand(mac, resolveCaptureProfile(mac));
    expect(command.file).toBe("/Applications/Obsidian.app/Contents/MacOS/Obsidian");
    expect(command.args).not.toContain("--no-sandbox");
    expect(command.args).toContain("--remote-debugging-port=9444");
    expect(command.args).toContain("--use-mock-keychain");
    expect(command.args).toContain("--mute-audio");
    expect(command.args).toContain("--password-store=basic");
  });

  test("unsupported platforms need an explicit executable", () => {
    const win = { vaultPath: "C:/v/D", platform: "win32" as const, env: {} };
    expect(() => captureLaunchCommand(win, resolveCaptureProfile(win))).toThrow(
      /pass --obsidian-app/,
    );
    const explicit = { ...win, obsidianApp: "C:/Obsidian/Obsidian.exe" };
    expect(captureLaunchCommand(explicit, resolveCaptureProfile(explicit)).file).toBe(
      "C:/Obsidian/Obsidian.exe",
    );
  });

  test("profile registers the vault and warns about an empty core-plugins.json", async () => {
    const dir = await createTempDir(tempDirectories, "capture-launch-");
    const vault = path.join(dir, "Vault");
    await fs.mkdir(path.join(vault, ".obsidian"), { recursive: true });
    await fs.writeFile(path.join(vault, ".obsidian", "core-plugins.json"), "[]");
    const profile = await prepareCaptureProfile({
      vaultPath: vault,
      root: path.join(dir, "root"),
      platform: "linux",
    });
    const registry = JSON.parse(
      await fs.readFile(path.join(profile.userDataPath, "obsidian.json"), "utf8"),
    ) as { cli: boolean; vaults: Record<string, { path: string; open: boolean }> };
    expect(registry.cli).toBe(true);
    expect(Object.values(registry.vaults)).toEqual([
      expect.objectContaining({ path: vault, open: true }),
    ]);
    expect(profile.warnings.join()).toMatch(/core-plugins\.json is \[\]/);
    await expect(
      prepareCaptureProfile({ vaultPath: path.join(dir, "missing"), root: path.join(dir, "r2") }),
    ).rejects.toThrow(/does not exist/);
  });
});

describe("capture screenshot", () => {
  test("clips in CSS px with padding and verifies the DPR-scaled PNG size", async () => {
    const fake = await fakeClient((method, params) => {
      if (method === "Page.captureScreenshot") return { result: { data: pngHeader(1160, 440) } };
      const expression = expr(params);
      if (expression.includes("vw: innerWidth")) {
        return value({
          rect: { x: 360, y: 200, width: 560, height: 200 },
          vw: 1280,
          vh: 800,
          dpr: 2,
        });
      }
      return value(true);
    });
    const dir = await createTempDir(tempDirectories, "capture-shot-");
    const info = await captureScreenshot(fake.client, path.join(dir, "m.png"), {
      target: { kind: "modal" },
      pad: 10,
    });
    expect(info).toMatchObject({
      width: 1160,
      height: 440,
      clip: { x: 350, y: 190, width: 580, height: 220 },
    });
    const shot = fake.sent.find((m) => m.method === "Page.captureScreenshot");
    expect(shot?.params).toMatchObject({
      clip: { x: 350, y: 190, width: 580, height: 220, scale: 1 },
    });
    // The target marker is always cleaned up afterwards.
    expect(String(fake.sent.at(-1)?.params.expression)).toContain("removeAttribute");
  });

  test("refuses off-screen targets and wrong-size output instead of writing a bad image", async () => {
    const offscreen = await fakeClient((_m, params) =>
      expr(params).includes("vw: innerWidth")
        ? value({ rect: { x: 0, y: -40, width: 560, height: 1200 }, vw: 1280, vh: 800, dpr: 2 })
        : value(true),
    );
    await expect(
      captureScreenshot(offscreen.client, "/nonexistent/x.png", { target: { kind: "modal" } }),
    ).rejects.toThrow(/exceeds the 1280x800 viewport/);

    const wrongSize = await fakeClient((method, params) => {
      if (method === "Page.captureScreenshot") return { result: { data: pngHeader(100, 100) } };
      return expr(params).includes("vw: innerWidth")
        ? value({ rect: { x: 0, y: 0, width: 1280, height: 800 }, vw: 1280, vh: 800, dpr: 2 })
        : value(true);
    });
    await expect(captureScreenshot(wrongSize.client, "/nonexistent/y.png")).rejects.toThrow(
      /expected 2560x1600/,
    );
  });

  test("missing modal is a clear error", async () => {
    const fake = await fakeClient(() => value(false));
    await expect(
      captureScreenshot(fake.client, "/nonexistent/z.png", { target: { kind: "modal" } }),
    ).rejects.toThrow(/No open modal/);
  });

  test("pngSize rejects non-PNG bytes", () => {
    expect(pngSize(Buffer.from(pngHeader(3, 4), "base64"))).toEqual({ width: 3, height: 4 });
    expect(() => pngSize(Buffer.from("nope"))).toThrow(/not a PNG/);
  });
});

describe("capture connect", () => {
  test("picks the main workspace even when a popout is listed first", async () => {
    const socketFor = (isMain: boolean): CdpSocket => {
      let listener: (data: string) => void = () => {};
      return {
        send: (data) => {
          const message = JSON.parse(data) as { id: number; params: { expression: string } };
          const popoutCheck = message.params.expression.includes("is-popout-window");
          queueMicrotask(() =>
            listener(JSON.stringify({ id: message.id, ...value(popoutCheck ? isMain : true) })),
          );
        },
        close: () => {},
        onMessage: (l) => {
          listener = l;
        },
      };
    };
    const connected: string[] = [];
    const client = await connectCapture({
      timeoutMs: 1000,
      deps: {
        fetchJson: () =>
          Promise.resolve([
            {
              type: "page",
              url: "app://obsidian.md/index.html",
              webSocketDebuggerUrl: "ws://popout",
            },
            {
              type: "page",
              url: "app://obsidian.md/index.html",
              webSocketDebuggerUrl: "ws://main",
            },
          ]),
        connect: (url) => {
          connected.push(url);
          return Promise.resolve(socketFor(url === "ws://main"));
        },
      },
    });
    expect(client).toBeInstanceOf(CdpClient);
    expect(connected).toEqual(["ws://popout", "ws://main"]);
  });
});

describe("capture connect candidates", () => {
  test("a failing earlier candidate does not hide a healthy later one", async () => {
    let listener: (data: string) => void = () => {};
    const healthy: CdpSocket = {
      send: (data) => {
        const message = JSON.parse(data) as { id: number };
        queueMicrotask(() => listener(JSON.stringify({ id: message.id, ...value(true) })));
      },
      close: () => {},
      onMessage: (l) => {
        listener = l;
      },
    };
    const client = await connectCapture({
      timeoutMs: 1000,
      deps: {
        fetchJson: () =>
          Promise.resolve([
            {
              type: "page",
              url: "app://obsidian.md/index.html",
              webSocketDebuggerUrl: "ws://broken",
            },
            {
              type: "page",
              url: "app://obsidian.md/index.html",
              webSocketDebuggerUrl: "ws://main",
            },
          ]),
        connect: (url) =>
          url === "ws://broken"
            ? Promise.reject(new Error("handshake rejected"))
            : Promise.resolve(healthy),
      },
    });
    expect(client).toBeInstanceOf(CdpClient);
  });
});

describe("capture connect budget", () => {
  test("an unresponsive first target does not use up the whole deadline", async () => {
    const socket = (answers: boolean): CdpSocket => {
      let listener: (data: string) => void = () => {};
      return {
        send: (data) => {
          if (!answers) return;
          const message = JSON.parse(data) as { id: number };
          queueMicrotask(() => listener(JSON.stringify({ id: message.id, ...value(true) })));
        },
        close: () => {},
        onMessage: (l) => {
          listener = l;
        },
      };
    };
    const started = Date.now();
    const client = await connectCapture({
      timeoutMs: 20_000,
      deps: {
        fetchJson: () =>
          Promise.resolve([
            {
              type: "page",
              url: "app://obsidian.md/index.html",
              webSocketDebuggerUrl: "ws://mute",
            },
            {
              type: "page",
              url: "app://obsidian.md/index.html",
              webSocketDebuggerUrl: "ws://main",
            },
          ]),
        connect: (url) => Promise.resolve(socket(url === "ws://main")),
      },
    });
    expect(client).toBeInstanceOf(CdpClient);
    expect(Date.now() - started).toBeLessThan(8000);
  }, 15_000);
});

describe("capture connect deadline", () => {
  test("a WebSocket handshake that never settles still honours the timeout", async () => {
    const started = Date.now();
    await expect(
      connectCapture({
        timeoutMs: 300,
        deps: {
          fetchJson: () =>
            Promise.resolve([
              { type: "page", url: "app://obsidian.md/index.html", webSocketDebuggerUrl: "ws://x" },
            ]),
          connect: () => new Promise<CdpSocket>(() => {}),
        },
      }),
    ).rejects.toThrow(/did not become ready: timed out/);
    expect(Date.now() - started).toBeLessThan(2000);
  });
});

describe("capture prepare", () => {
  test("waits for the requested dimensions and theme to coexist in a rendered frame", async () => {
    let frames = 0;
    const fake = await fakeClient((_method, params) => {
      if (!expr(params).includes("const out = { width: innerWidth")) return value(true);
      frames++;
      return value({
        width: frames === 1 ? 800 : 1024,
        height: 768,
        devicePixelRatio: 1,
        theme: frames < 3 ? "light" : "dark",
      });
    });
    const options = { width: 1024, height: 768, theme: "dark" as const, timeoutMs: 1000 };
    await expect(prepareCapture(fake.client, options)).resolves.toMatchObject({
      width: 1024,
      height: 768,
      theme: "dark",
    });
  });

  test("aborting preparation prevents a successful stale capture", async () => {
    const controller = new AbortController();
    const fake = await fakeClient(() =>
      value({ width: 1024, height: 768, theme: "light", devicePixelRatio: 1 }),
    );
    const options = { theme: "light" as const, signal: controller.signal };
    controller.abort(new Error("capture cancelled"));
    await expect(prepareCapture(fake.client, options)).rejects.toThrow("capture cancelled");
    expect(fake.sent).toHaveLength(0);
  });
  test("times out with actual viewport and missing theme class before capture", async () => {
    const { client } = await fakeClient(() => value(true));
    const page = {
      innerWidth: 800,
      innerHeight: 600,
      devicePixelRatio: 1,
      document: { body: { classList: { contains: () => false } } },
      window: { app: { changeTheme() {} } },
      require: () => ({
        remote: {
          getCurrentWindow: () => ({
            isFullScreen: () => false,
            isMaximized: () => false,
            setContentSize() {},
          }),
        },
      }),
      requestAnimationFrame: queueMicrotask,
      setTimeout: queueMicrotask,
    };
    client.evaluate = async (expression) => ({ value: await runInNewContext(expression, page) });
    const options = { width: 1024, height: 768, theme: "light" as const, timeoutMs: 50 };
    await expect
      .soft(prepareCapture(client, options))
      .rejects.toThrow(/timed out.*800.*1024.*600.*768.*theme.*light/i);
    await expect(prepareCapture(client, { ...options, width: 800, height: 600 })).rejects.toThrow(
      /timed out.*theme.*light/i,
    );
  });
  test("a size-only prepare leaves the capture CSS alone; an explicit false rewrites it", async () => {
    const state = { width: 1280, height: 800, devicePixelRatio: 2, theme: "light" };
    const fake = await fakeClient((_m, params) =>
      value(expr(params).includes("const out = { width: innerWidth") ? state : true),
    );
    const touchesStyle = () =>
      fake.sent.some((m) => expr(m.params).includes("obsidian-e2e-capture-style"));
    await prepareCapture(fake.client, { width: 1280, height: 800 });
    expect(touchesStyle()).toBe(false);
    await prepareCapture(fake.client, { hideSecretWarning: false });
    expect(touchesStyle()).toBe(true);
  });
});

describe("capture type", () => {
  test("maps in-page outcomes to errors", async () => {
    const cases = [
      ["missing", /No element matches/],
      ["noteditable", /not an editable element/],
      ["nofocus", /No editable element/],
      ["rejected", /does not accept text/],
    ] as const;
    for (const [outcome, message] of cases) {
      const fake = await fakeClient(() => value(outcome));
      await expect(
        typeText(fake.client, "hi", { selector: outcome === "nofocus" ? undefined : ".x" }),
      ).rejects.toThrow(message);
    }
    const ok = await fakeClient(() => value("ok"));
    await expect(typeText(ok.client, "hi")).resolves.toBeUndefined();
  });
});

describe("capture record", () => {
  test("concat list gives each frame its real duration and extends the last to stop", () => {
    const list = buildConcatList(
      [
        { file: "/t/a.jpg", timestamp: 10.1 },
        { file: "/t/b.jpg", timestamp: 10.5 },
      ],
      10,
      12,
    );
    expect(list).toBe(
      "ffconcat version 1.0\nfile '/t/a.jpg'\nduration 0.5000\nfile '/t/b.jpg'\nduration 1.5000\nfile '/t/b.jpg'\n",
    );
    expect(() => buildConcatList([], 0, 1)).toThrow(/no frames/);
    // A frame stamped before start does not stretch the timeline.
    const early = buildConcatList(
      [
        { file: "/t/a.jpg", timestamp: 9.9 },
        { file: "/t/b.jpg", timestamp: 10.5 },
      ],
      10,
      11,
    );
    expect(early).toContain("duration 0.5000\nfile '/t/b.jpg'\nduration 0.5000");
    // An instant take still holds its only frame for one output frame.
    expect(buildConcatList([{ file: "/t/a.jpg", timestamp: 5 }], 5, 5.01, 0.1)).toContain(
      "duration 0.1000",
    );
  });

  test("an explicit x11 backend refuses to fall back when x11 is unusable", async () => {
    const fake = await fakeClient(() => value({ reason: "no X11 DISPLAY" }));
    await expect(
      startRecording(fake.client, "/nonexistent/x.webm", { backend: "x11" }),
    ).rejects.toThrow(/x11 backend unavailable: no X11 DISPLAY/);
  });

  test("aborting the signal cancels a screencast setup that never gets an answer", async () => {
    const fake = await fakeClient((method) =>
      method === "Page.enable" ? { id: -1 } : { result: {} },
    );
    const before = new Set(await fs.readdir(os.tmpdir()));
    const controller = new AbortController();
    const starting = startRecording(fake.client, "/tmp/never.webm", {
      backend: "screencast",
      signal: controller.signal,
    });
    setTimeout(() => controller.abort(), 20);
    await expect(starting).rejects.toThrow(/recording (setup )?cancelled/);
    const leftovers = (await fs.readdir(os.tmpdir())).filter(
      (name) => name.startsWith("obsidian-e2e-rec-") && !before.has(name),
    );
    expect(leftovers).toEqual([]);
  }, 10_000);

  test("aborting cancels x11 detection that never gets an answer", async () => {
    const fake = await fakeClient(() => ({ id: -1 }));
    const controller = new AbortController();
    const starting = startRecording(fake.client, "/tmp/never.webm", { signal: controller.signal });
    setTimeout(() => controller.abort(), 20);
    await expect(starting).rejects.toThrow(/recording (setup )?cancelled/);
  });

  test("stop({signal}) aborts a zero-frame still fallback the renderer never answers", async () => {
    const fake = await fakeClient((method) =>
      method === "Page.captureScreenshot" ? { id: -1 } : { result: {} },
    );
    const before = new Set(await fs.readdir(os.tmpdir()));
    const recording = await startRecording(fake.client, "/tmp/never.webm", {
      backend: "screencast",
    });
    const controller = new AbortController();
    const stopping = recording.stop({ signal: controller.signal });
    setTimeout(() => controller.abort(), 400);
    const started = Date.now();
    await expect(stopping).rejects.toThrow(/cancelled/);
    expect(Date.now() - started).toBeLessThan(3000);
    const leftovers = (await fs.readdir(os.tmpdir())).filter(
      (name) => name.startsWith("obsidian-e2e-rec-") && !before.has(name),
    );
    expect(leftovers).toEqual([]);
  }, 10_000);

  test("a screencast take that ends on a still screen encodes to its wall-clock length", async () => {
    const jpeg = (color: string) =>
      execFileSync("ffmpeg", [
        "-v",
        "error",
        "-f",
        "lavfi",
        "-i",
        `color=${color}:s=64x64`,
        "-frames:v",
        "1",
        "-f",
        "mjpeg",
        "-",
      ]).toString("base64");
    const fake = await fakeClient(() => ({ result: {} }));
    const output = path.join(await createTempDir(tempDirectories, "capture-rec-"), "take.webm");
    const recording = await startRecording(fake.client, output, { backend: "screencast" });
    for (const color of ["red", "blue"]) {
      fake.emit("Page.screencastFrame", {
        sessionId: 1,
        data: jpeg(color),
        metadata: { timestamp: Date.now() / 1000 },
      });
      await new Promise((r) => setTimeout(r, 200));
    }
    await new Promise((r) => setTimeout(r, 1500));
    const result = await recording.stop();
    expect(Math.abs(result.durationSeconds! - result.wallSeconds)).toBeLessThan(0.2);
  }, 20_000);

  /** Start an x11 take of a made-up display that turns white with the next animation frame. */
  async function startX11Take(
    fps: number,
    grab?: Parameters<typeof installX11GrabStandIn>[0],
    animationFrames: Record<string, unknown> = value(true),
  ) {
    const display = await installX11GrabStandIn(grab);
    vi.stubEnv("PATH", display.path);
    onTestFinished(() => void vi.unstubAllEnvs());
    const region = { x: 0, y: 0, width: 64, height: 64 };
    const fake = await fakeClient((_, params) => {
      if (expr(params).includes("requestAnimationFrame")) {
        display.turnWhite();
        return animationFrames;
      }
      return value({ display: ":0", dedicated: true, region });
    });
    const output = path.join(await createTempDir(tempDirectories, "capture-rec-"), "take.webm");
    const recording = await startRecording(fake.client, output, { backend: "x11", fps });
    return { output, recording, sent: fake.sent };
  }

  test.each([
    { name: "a late first progress report", fps: 30, reportDelayMs: 400 },
    { name: "frames grabbed after stop", fps: 30, stopDelayMs: 400 },
    { name: "having only a few frames", fps: 5 },
  ])("an x11 take encodes to its wall-clock length despite $name", async ({ fps, ...grab }) => {
    const { recording } = await startX11Take(fps, grab);
    await new Promise((r) => setTimeout(r, 500));
    const result = await recording.stop();
    // The last grab is on screen for one more frame, and both ends round.
    const rounding = 2 / fps;
    expect(Math.abs(result.durationSeconds! - result.wallSeconds)).toBeLessThan(rounding);
    // The first grab came before the report. A later start would cut the video's end.
    expect(result.durationSeconds).toBeGreaterThan(((grab.reportDelayMs ?? 0) + 500) / 1000);
  });

  test("an x11 take ends with the state of the screen at stop", async () => {
    const fps = 5;
    const { output, recording } = await startX11Take(fps);
    // Stop a quarter frame after a grab, which is then still black.
    const frame = (Date.now() / 1000) * fps;
    await new Promise((r) => setTimeout(r, (1000 * (Math.ceil(frame) + 0.8 - frame)) / fps));
    await recording.stop();
    const luma = execFileSync("ffmpeg", [
      "-v",
      "error",
      "-i",
      output,
      "-vf",
      "scale=1:1,format=gray",
      "-f",
      "rawvideo",
      "-",
    ]);
    expect([luma.at(0)! > 127, luma.at(-1)! > 127]).toEqual([false, true]);
  });

  test("an x11 take survives a page reload during stop", async () => {
    const reloaded = { error: { message: "Inspected target navigated or closed" } };
    const { recording } = await startX11Take(30, {}, reloaded);
    await expect(recording.stop()).resolves.toMatchObject({ backend: "x11" });
  });

  test("an x11 stop waits for animation frames only while the window is visible", async () => {
    const { recording, sent } = await startX11Take(30);
    await recording.stop();
    const wait = sent.map(({ params }) => expr(params)).find((e) => e.includes("AnimationFrame"))!;
    const open = (hidden: boolean) => {
      const document = Object.assign(new EventTarget(), { hidden });
      const frames: Array<() => void> = [];
      const requestAnimationFrame = (callback: () => void) => frames.push(callback);
      const answer = runInNewContext(wait, { document, requestAnimationFrame }) as unknown;
      return {
        document,
        nextFrame: () => frames.shift()!(),
        answer: () =>
          Promise.race([answer, new Promise((r) => setImmediate(() => r("still waiting")))]),
      };
    };

    const hiddenMeanwhile = open(false);
    hiddenMeanwhile.nextFrame();
    hiddenMeanwhile.document.dispatchEvent(new Event("visibilitychange"));
    expect(await hiddenMeanwhile.answer()).toBe(true);

    const visible = open(false);
    visible.nextFrame();
    visible.nextFrame();
    expect(await visible.answer()).toBe("still waiting");
    visible.nextFrame();
    expect(await visible.answer()).toBe(true);
    expect(getEventListeners(visible.document, "visibilitychange")).toEqual([]);

    expect(await open(true).answer()).toBe(true);
  });

  test("an x11 take reports the frames dropped while the grab was stalled", async () => {
    const { recording } = await startX11Take(30, { stallMs: 400 });
    await new Promise((r) => setTimeout(r, 800));
    const result = await recording.stop();
    expect(result.droppedFrames).toBe(12);
    expect(result.capturedFrames).toBe(result.frames! - 12);
  });

  test("only webm/mp4 outputs are accepted", () => {
    expect(encoderArgs("x.webm", 10)).toContain("libvpx-vp9");
    expect(encoderArgs("x.mp4", 10)).toContain("libx264");
    expect(() => encoderArgs("x.gif", 10)).toThrow(/Unsupported recording format/);
  });

  test("abort stops the screencast, removes frames, and never touches an existing output", async () => {
    const fake = await fakeClient(() => ({ result: {} }));
    const dir = await createTempDir(tempDirectories, "capture-rec-");
    const output = path.join(dir, "take.webm");
    await fs.writeFile(output, "previous good take");
    const before = new Set(await fs.readdir(os.tmpdir()));
    const recording = await startRecording(fake.client, output, { backend: "screencast" });
    fake.emit("Page.screencastFrame", {
      sessionId: 1,
      data: Buffer.from("jpeg").toString("base64"),
      metadata: { timestamp: Date.now() / 1000 },
    });
    await new Promise((r) => setTimeout(r, 10));
    await recording.abort();
    const leftovers = (await fs.readdir(os.tmpdir())).filter(
      (name) => name.startsWith("obsidian-e2e-rec-") && !before.has(name),
    );
    expect(leftovers).toEqual([]);
    expect(await fs.readFile(output, "utf8")).toBe("previous good take");
    const methods = fake.sent.map((m) => m.method);
    expect(methods).toContain("Page.screencastFrameAck");
    expect(methods).toContain("Page.stopScreencast");
  });
});

describe("CdpClient extensions", () => {
  test("call throws on protocol errors; a dropped socket fails pending calls fast", async () => {
    const fake = await fakeClient((method) =>
      method === "Bad.method" ? { error: { message: "nope" } } : { result: { ok: 1 } },
    );
    await expect(fake.client.call("Good.method")).resolves.toEqual({ ok: 1 });
    await expect(fake.client.call("Bad.method")).rejects.toThrow(/Bad.method failed: nope/);
    fake.drop();
    await expect(fake.client.call("Good.method")).rejects.toThrow(/socket closed/);
  });

  test("close() fails a call whose reply never arrives", async () => {
    const fake = await fakeClient((method) =>
      method === "Hang.forever" ? { id: -1 } : { result: {} },
    );
    const pending = fake.client.call("Hang.forever");
    await fake.client.close();
    await expect(pending).rejects.toThrow(/socket closed/);
  });

  test("a custom target selector with no match reports it generically", async () => {
    await expect(
      CdpClient.connect(9333, {
        fetchJson: () => Promise.resolve([{ type: "page", url: "about:blank" }]),
        selectTarget: () => undefined,
      }),
    ).rejects.toThrow(/No matching page target on CDP port 9333/);
  });
});

test("uses the Linux executable override and disk-backed shared memory", () => {
  const options = {
    vaultPath: "/v",
    platform: "linux" as const,
    xvfb: false,
    env: { OBSIDIAN_APP: "app" },
  };
  const profile = resolveCaptureProfile(options);
  expect(captureLaunchCommand(options, profile).file).toBe("app");
  expect(captureLaunchCommand({ ...options, env: {} }, profile).file).toBe(
    "/opt/Obsidian/obsidian",
  );
  expect(captureLaunchCommand({ ...options, obsidianApp: "explicit" }, profile).file).toBe(
    "explicit",
  );
  expect(captureLaunchCommand(options, profile).args).toContain("--disable-dev-shm-usage");
});
