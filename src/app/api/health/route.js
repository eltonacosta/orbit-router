import { NextResponse } from "next/server";
import fs from "node:fs";
import path from "node:path";
import { DATA_DIR, isDataDirMounted } from "@/lib/dataDir.js";

const CORS_HEADERS = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Methods": "GET, OPTIONS",
  "Access-Control-Allow-Headers": "*",
};

/**
 * GET /api/health
 *
 * Two different questions, answered separately on purpose:
 *
 * - The process is alive (`ok`), which is what a liveness probe needs.
 * - Its state survives a redeploy (`storage`), which is what a deployment needs.
 *
 * A container with no volume mounted at DATA_DIR runs perfectly and loses every
 * provider and key on the next deploy. Reporting only `ok` made that invisible.
 *
 * `storage.durable` comes from whether DATA_DIR is its own mount, not from
 * whether it exists or is writable: the Dockerfile creates and chowns the
 * directory, so both of those are always true even with no volume at all.
 * `storage.writable` is reported alongside because a mount the process cannot
 * write to is a different failure with a different fix.
 */
function probeStorage() {
  let writable = false;
  let writeError = null;
  try {
    const probe = path.join(DATA_DIR, `.health-probe-${process.pid}`);
    fs.writeFileSync(probe, "");
    fs.rmSync(probe, { force: true });
    writable = true;
  } catch (cause) {
    writeError = cause?.code || cause?.message || String(cause);
  }

  const mounted = isDataDirMounted();
  return {
    directory: DATA_DIR,
    mounted,
    writable,
    // Not a mount means writes go to the container layer and disappear on the
    // next deploy. `null` is "unknown" (Windows dev), not "broken".
    durable: mounted !== false && writable,
    ...(writeError ? { error: writeError } : {}),
  };
}

export async function GET() {
  return NextResponse.json(
    {
      ok: true,
      // Deliberately NOT folded into `ok`: a restart-on-failure probe would
      // crash-loop a container the operator can only fix by adding a mount in
      // the platform UI. Monitor this field; do not restart on it.
      storage: probeStorage(),
    },
    { headers: CORS_HEADERS },
  );
}

export async function OPTIONS() {
  return new NextResponse(null, { status: 204, headers: CORS_HEADERS });
}
