// DATA_DIR durability is detected from the mount table, not from the env var or
// from writability. This is the contract that makes a volume-less deployment
// visible instead of silent.
//
// Measured on a real container, not assumed:
//   no volume  -> no /proc/mounts entry for /app/data, stat.dev equal to /app
//   named vol  -> /proc/mounts lists /app/data, stat.dev differs from /app
//
// Why env/writability cannot answer this: the Dockerfile sets
// DATA_DIR=/app/data and creates+chowns the directory, so both are always true
// even with no volume at all.
//
// The detection is extracted into a pure function so the decision can be tested
// without mocking node:fs (a mock of fs is what made the first version of this
// test lie: it returned null and looked like a product bug).

import { describe, it, expect } from "vitest";
import { isPathMounted } from "../../src/lib/dataDir.js";

describe("isPathMounted (pure)", () => {
  it("returns false when the path is not listed and shares the parent's device", () => {
    expect(
      isPathMounted({
        mountTable: "overlay / overlay rw 0 0\n",
        path: "/app/data",
        parentPath: "/app",
        deviceOf: () => 93,
      }),
    ).toBe(false);
  });

  it("returns true when the mount table lists the path", () => {
    expect(
      isPathMounted({
        mountTable: "/dev/sdd /app/data ext4 rw,relatime 0 0\n",
        path: "/app/data",
        parentPath: "/app",
        deviceOf: (p) => (p === "/app/data" ? 2096 : 104),
      }),
    ).toBe(true);
  });

  it("returns true for a bind mount that differs only by device id", () => {
    expect(
      isPathMounted({
        mountTable: "",
        path: "/app/data",
        parentPath: "/app",
        deviceOf: (p) => (p === "/app/data" ? 2096 : 104),
      }),
    ).toBe(true);
  });

  it("does not claim a mount for a sibling path", () => {
    // A naive prefix match would treat /app/data-home as /app/data.
    expect(
      isPathMounted({
        mountTable: "/dev/sdd /app/data-home ext4 rw 0 0\n",
        path: "/app/data",
        parentPath: "/app",
        deviceOf: () => 93,
      }),
    ).toBe(false);
  });

  it("normalizes a trailing slash before comparing", () => {
    expect(
      isPathMounted({
        mountTable: "/dev/sdd /app/data ext4 rw 0 0\n",
        path: "/app/data/",
        parentPath: "/app",
        deviceOf: () => 93,
      }),
    ).toBe(true);
  });

  it("returns null (unknown, not broken) when inspecting the path throws", () => {
    expect(
      isPathMounted({
        mountTable: "",
        path: "/app/data",
        parentPath: "/app",
        deviceOf: () => {
          throw Object.assign(new Error("ENOENT"), { code: "ENOENT" });
        },
      }),
    ).toBeNull();
  });
});

describe("isPathMounted against the real machine", () => {
  it("reports the platform default as unknown on Windows", async () => {
    const { isDataDirMounted } = await import("../../src/lib/dataDir.js");
    if (process.platform === "win32") {
      expect(isDataDirMounted()).toBeNull();
    } else {
      // On Linux/macOS the answer is a boolean, never a throw.
      expect(typeof isDataDirMounted()).toBe("boolean");
    }
  });
});
