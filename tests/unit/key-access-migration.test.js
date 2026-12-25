// Per-API-key access control: a DB written by the previous schema (apiKeys
// without the access columns, schemaVersion 1) upgrades in place; every existing
// key stays unrestricted. Backup export/import carries access, and older backups restore
// as unrestricted.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";

vi.mock("@/shared/utils/machineId", () => ({ getConsistentMachineId: async () => "test-machine" }));

let tempDir;
const originalDataDir = process.env.DATA_DIR;

function writeLegacyDb(dir) {
  // The apiKeys DDL as it was before the access columns + a stamped v1 _meta.
  fs.mkdirSync(path.join(dir, "db"), { recursive: true });
  const db = new DatabaseSync(path.join(dir, "db", "data.sqlite"));
  db.exec(`CREATE TABLE _meta (key TEXT PRIMARY KEY, value TEXT NOT NULL)`);
  db.exec(`INSERT INTO _meta(key, value) VALUES ('schemaVersion', '1'), ('backupSchemaVersion', '1')`);
  db.exec(`CREATE TABLE apiKeys (id TEXT PRIMARY KEY, key TEXT UNIQUE NOT NULL, name TEXT, machineId TEXT, isActive INTEGER DEFAULT 1, createdAt TEXT NOT NULL)`);
  const ins = db.prepare(`INSERT INTO apiKeys(id, key, name, machineId, isActive, createdAt) VALUES (?, ?, ?, ?, ?, ?)`);
  ins.run("k1", "sk-legacy-one", "Default Key", "m", 1, "2026-09-01T00:00:00.000Z");
  ins.run("k2", "sk-legacy-two", "paused", "m", 0, "2026-09-02T00:00:00.000Z");
  db.close();
}

async function boot() {
  delete global._dbAdapter;
  vi.resetModules();
  const db = await import("@/lib/db/index.js");
  const { getAdapter } = await import("@/lib/db/driver.js");
  return { db, adapter: await getAdapter() };
}

beforeEach(() => {
  tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "9router-key-access-"));
  process.env.DATA_DIR = tempDir;
});

afterEach(() => {
  try { global._dbAdapter?.instance?.close?.(); } catch {}
  delete global._dbAdapter;
  if (tempDir) fs.rmSync(tempDir, { recursive: true, force: true });
  if (originalDataDir === undefined) delete process.env.DATA_DIR;
  else process.env.DATA_DIR = originalDataDir;
});

describe("apiKeys access columns: upgrade from the previous schema", () => {
  it("adds the columns, keeps every row, and reads every existing key as unrestricted", async () => {
    writeLegacyDb(tempDir);
    const { db, adapter } = await boot();

    const cols = adapter.all(`PRAGMA table_info(apiKeys)`).map((c) => c.name);
    expect(cols).toEqual(expect.arrayContaining(["accessRestricted", "accessAllow", "note", "limitType", "limitValue", "limitReset", "expiresAt"]));
    expect(adapter.get(`SELECT name FROM sqlite_master WHERE name = 'idx_uh_key_ts'`)).toBeTruthy();

    const keys = await db.getApiKeys();
    expect(keys.map((k) => [k.id, k.name, k.isActive, k.access])).toEqual([
      ["k1", "Default Key", true, { restricted: false, allow: [] }],
      ["k2", "paused", false, { restricted: false, allow: [] }],
    ]);
    expect(await db.validateApiKey("sk-legacy-one")).toBe(true);
    expect((await db.getApiKeyByKey("sk-legacy-one")).access.restricted).toBe(false);

    // The schema bump took the pre-change safety backup.
    const { SCHEMA_VERSION } = await import("@/lib/db/schema.js");
    const backups = fs.readdirSync(path.join(tempDir, "db", "backups"));
    expect(SCHEMA_VERSION).toBe(3);
    expect(backups.some((d) => d.startsWith(`schema-1-to-${SCHEMA_VERSION}`))).toBe(true);
  });

  it("persists access through update, new keys default to unrestricted", async () => {
    writeLegacyDb(tempDir);
    const { db } = await boot();
    const updated = await db.updateApiKey("k1", { access: { restricted: true, allow: ["Main", "cx/gpt-5"] } });
    expect(updated.access).toEqual({ restricted: true, allow: ["Main", "cx/gpt-5"] });
    expect((await db.getApiKeyById("k1")).access).toEqual({ restricted: true, allow: ["Main", "cx/gpt-5"] });
    // Unrelated updates (pause/resume) keep the access.
    await db.updateApiKey("k1", { isActive: false });
    expect((await db.getApiKeyById("k1")).access.restricted).toBe(true);

    const created = await db.createApiKey("fresh", "machine-1");
    expect(created.access).toEqual({ restricted: false, allow: [] });
    expect((await db.getApiKeyById(created.id)).access).toEqual({ restricted: false, allow: [] });
  });

  it("charges only the key's usage within the current calendar period", async () => {
    writeLegacyDb(tempDir);
    const { db, adapter } = await boot();
    const now = new Date(2026, 8, 15, 12);
    const rows = [
      [new Date(2026, 8, 14, 23), "sk-legacy-one", 100, 200, 2],
      [new Date(2026, 8, 15), "sk-legacy-one", 10, 15, 1],
      [now, "sk-legacy-one", 5, null, 0.25],
      [now, "sk-legacy-two", 100, 200, 4],
      [new Date(2026, 8, 16), "sk-legacy-one", 100, 200, 8],
    ];
    for (const [date, key, prompt, completion, cost] of rows) {
      adapter.run(`INSERT INTO usageHistory(timestamp, apiKey, promptTokens, completionTokens, cost) VALUES(?, ?, ?, ?, ?)`,
        [date.toISOString(), key, prompt, completion, cost]);
    }
    await expect(db.getApiKeyPeriodUsage("sk-legacy-one", "daily", now)).resolves.toEqual({ tokens: 30, cost: 1.25 });
    await expect(db.getApiKeyPeriodUsage("sk-legacy-one", "never", now)).resolves.toEqual({ tokens: 630, cost: 11.25 });
  });

  it("validates and persists limits, expiry, and notes through the key API", async () => {
    const { db } = await boot();
    const { GET, POST } = await import("@/app/api/keys/route.js");
    const { PUT } = await import("@/app/api/keys/[id]/route.js");
    const request = (method, body) => new Request("http://localhost/api/keys", {
      method, headers: { "content-type": "application/json" }, body: JSON.stringify(body),
    });
    const limit = { type: "tokens", reset: "daily", value: 10 };
    const expiresAt = "2000-01-01T00:00:00.000Z";
    for (const badLimit of [{ ...limit, value: true }, { ...limit, value: 0.5 }, { ...limit, reset: "hourly" }]) {
      expect((await POST(request("POST", { name: "Invalid", limit: badLimit }))).status).toBe(400);
    }
    const created = await POST(request("POST", { name: "Budgeted", limit, expiresAt }));
    expect(created.status).toBe(201);
    const { id, key } = await created.json();
    expect(await db.validateApiKey(key)).toBe(false);
    const listed = await (await GET()).json();
    expect(listed.keys.find((k) => k.id === id)).toMatchObject({ limit, expiresAt, limitStatus: { expired: true, blocked: false } });

    const updated = await PUT(request("PUT", { note: " test note ", limit: null, expiresAt: null }), { params: { id } });
    expect(updated.status).toBe(200);
    expect((await updated.json()).key).toMatchObject({ note: "test note", limit: null, expiresAt: null });
    expect(await db.validateApiKey(key)).toBe(true);
  });

  it("round-trips passkeys and API key metadata; legacy fields default safely", async () => {
    writeLegacyDb(tempDir);
    const { db } = await boot();
    const metadata = {
      note: "Owner's note",
      access: { restricted: true, allow: ["Main"] },
      limit: { type: "usd", value: 4.5, reset: "weekly" },
      expiresAt: "2099-01-01T00:00:00.000Z",
    };
    await db.updateApiKey("k1", metadata);
    await db.createPasskey({ id: "credential-1", publicKey: "public-key", counter: 3,
      name: "Backup key", transports: ["internal"], backedUp: true, createdAt: "2026-09-01T00:00:00.000Z" });
    const passkey = await db.getPasskeyByCredentialId("credential-1");
    const dump = await db.exportDb();
    expect(dump.apiKeys.find((k) => k.id === "k1")).toMatchObject(metadata);
    expect(dump.passkeys[0]).toMatchObject({ credentialId: "credential-1", publicKey: "public-key", counter: 3 });

    await db.importDb(dump);
    expect(await db.getApiKeyById("k1")).toMatchObject(metadata);
    expect(await db.getPasskeyByCredentialId("credential-1")).toEqual(passkey);

    const legacy = { ...dump, apiKeys: dump.apiKeys.map(({ access, note, limit, expiresAt, ...rest }) => rest) };
    await db.importDb(legacy);
    expect(await db.getApiKeyById("k1")).toMatchObject({
      access: { restricted: false, allow: [] }, note: null, limit: null, expiresAt: null,
    });

    for (const [patch, error] of [
      [{ access: { restricted: "yes", allow: [] } }, /access/],
      [{ limit: { type: "usd", value: -4, reset: "weekly" } }, /Limit/],
      [{ expiresAt: "not-a-date" }, /expiresAt/],
    ]) {
      await expect(db.importDb({ ...dump, apiKeys: [{ ...dump.apiKeys[0], ...patch }] })).rejects.toThrow(error);
      expect(await db.getApiKeys()).toHaveLength(2);
      expect(await db.getPasskeyByCredentialId("credential-1")).toEqual(passkey);
    }
  });
});
