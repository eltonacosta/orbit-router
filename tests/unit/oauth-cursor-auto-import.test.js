import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { join } from "node:path";
import { promisify } from "node:util";
import { encryptCursorSafeStorage } from "../../open-sse/utils/cursorSession.js";

const mocks = vi.hoisted(() => ({
  access: vi.fn(),
  execFile: vi.fn(),
  get: vi.fn(),
  close: vi.fn(),
  failOpen: false,
}));

vi.mock("next/server", () => ({ NextResponse: { json: (body, init) => Response.json(body, init) } }));
vi.mock("os", () => ({ homedir: () => "/mock/home" }));
vi.mock("fs/promises", () => ({ access: mocks.access, constants: { R_OK: 4 } }));
vi.mock("child_process", () => {
  // Preserve execFile's named stdout result when the route promisifies it.
  mocks.execFile[promisify.custom] = (bin, args, options) => new Promise((resolve, reject) => {
    mocks.execFile(bin, args, options, (error, stdout, stderr) => {
      if (error) reject(error);
      else resolve({ stdout, stderr });
    });
  });
  return { execFile: mocks.execFile };
});
vi.mock("better-sqlite3", () => ({
  default: class Database {
    constructor() {
      if (mocks.failOpen) throw new Error("SQLITE_CANTOPEN");
    }
    prepare() { return { get: mocks.get }; }
    close() { mocks.close(); }
  },
}));

import { GET } from "../../src/app/api/oauth/cursor/auto-import/route.js";

const dbPath = join("/mock/home", "Library/Application Support/Cursor/User/globalStorage/state.vscdb");
const dpopJwk = { kty: "EC", crv: "P-256", x: "x", y: "y", d: "d" };

function stored(values) {
  mocks.get.mockImplementation((key) => key in values ? { value: values[key] } : undefined);
}

const platformDescriptor = Object.getOwnPropertyDescriptor(process, "platform");
function setPlatform(platform) {
  Object.defineProperty(process, "platform", { ...platformDescriptor, value: platform });
}

describe("GET /api/oauth/cursor/auto-import", () => {
  beforeEach(() => {
    vi.resetAllMocks();
    setPlatform("darwin");
    mocks.failOpen = false;
    mocks.access.mockResolvedValue(undefined);
    mocks.execFile.mockImplementation((_bin, _args, _options, callback) => callback(new Error("unavailable")));
  });

  afterEach(() => Object.defineProperty(process, "platform", platformDescriptor));

  it("reports the paths checked when no macOS database is readable", async () => {
    mocks.access.mockRejectedValue(new Error("ENOENT"));
    expect(await (await GET()).json()).toEqual({
      found: false,
      error: expect.stringContaining(dbPath),
    });
    expect(mocks.access).toHaveBeenCalledTimes(2);
  });

  it("falls back to manual entry when neither SQLite reader can open the database", async () => {
    mocks.failOpen = true;
    expect(await (await GET()).json()).toEqual({ found: false, windowsManual: true, dbPath });
    expect(mocks.execFile).toHaveBeenCalledWith("sqlite3", expect.any(Array), expect.any(Object), expect.any(Function));
  });

  it("extracts access, refresh, DPoP and machine credentials from the native database", async () => {
    stored({
      "cursorAuth/accessToken": "test-token",
      "cursorAuth/refreshToken": "session_rt_test",
      "cursorAuth/dpopKey": JSON.stringify(dpopJwk),
      "storage.serviceMachineId": "test-machine-id",
    });
    expect(await (await GET()).json()).toEqual({
      found: true,
      accessToken: "test-token",
      refreshToken: "session_rt_test",
      dpopJwk,
      machineId: "test-machine-id",
    });
    expect(mocks.close).toHaveBeenCalledTimes(1);
    expect(mocks.execFile).not.toHaveBeenCalled();
  });

  it("unwraps JSON strings and probes alternate known keys", async () => {
    stored({
      "cursorAuth/token": '"json-token"',
      "telemetry.machineId": '"json-machine-id"',
    });
    expect(await (await GET()).json()).toEqual({ found: true, accessToken: "json-token", machineId: "json-machine-id" });
  });

  it("tries the CLI when the native reader cannot supply a complete session", async () => {
    stored({ "cursorAuth/accessToken": "incomplete-token" });
    mocks.execFile.mockImplementation((bin, [path, sql], _options, callback) => {
      expect(bin).toBe("sqlite3");
      expect(path).toBe(dbPath);
      const value = {
        "cursorAuth/accessToken": '"cli-token"',
        "cursorAuth/refreshToken": '"session_rt_cli"',
        "storage.serviceMachineId": "cli-machine",
      }[sql.match(/key='([^']+)'/)[1]];
      callback(null, value ? `${value}\n` : "");
    });
    expect(await (await GET()).json()).toEqual({
      found: true, accessToken: "cli-token", refreshToken: "session_rt_cli", machineId: "cli-machine",
    });
    expect(mocks.close).toHaveBeenCalledTimes(1);
  });

  it("decrypts a macOS safe-storage session using the Cursor keychain entry", async () => {
    const password = "mock-password";
    stored({
      "cursorAuth/accessToken": encryptCursorSafeStorage("decrypted-token", password),
      "cursorAuth/refreshToken": encryptCursorSafeStorage("session_rt_decrypted", password),
      "storage.serviceMachineId": "test-machine-id",
    });
    mocks.execFile.mockImplementation((bin, args, _options, callback) => {
      expect(bin).toBe("security");
      expect(args).toContain("Cursor Safe Storage");
      callback(null, `${password}\n`);
    });
    expect(await (await GET()).json()).toEqual({
      found: true, accessToken: "decrypted-token", refreshToken: "session_rt_decrypted", machineId: "test-machine-id",
    });
  });

  it("reports a keychain error without falling through to the SQLite CLI", async () => {
    stored({
      "cursorAuth/accessToken": encryptCursorSafeStorage("decrypted-token", "mock-password"),
      "storage.serviceMachineId": "test-machine-id",
    });
    const response = await GET();
    expect(response.status).toBe(500);
    expect(await response.json()).toEqual({ found: false, error: "unavailable" });
    expect(mocks.execFile.mock.calls.map(([command]) => command)).toEqual(["security"]);
  });

  it("reports a missing Linux installation even when stale config exists", async () => {
    setPlatform("linux");
    mocks.access.mockResolvedValueOnce(undefined).mockRejectedValue(new Error("ENOENT"));
    expect(await (await GET()).json()).toEqual({ found: false, error: expect.stringContaining("does not appear to be installed") });
    expect(mocks.get).not.toHaveBeenCalled();
  });

  it("rejects an unsupported platform before probing disk", async () => {
    setPlatform("freebsd");
    const response = await GET();
    expect(response.status).toBe(400);
    expect(await response.json()).toEqual({ found: false, error: "Unsupported platform" });
    expect(mocks.access).not.toHaveBeenCalled();
  });
});
