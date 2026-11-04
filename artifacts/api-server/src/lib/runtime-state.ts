import path from "node:path";

// Keep operational state out of Git and outside the build/dist directory.
// Ubuntu services may override this with a local, service-writable disk path.
export function runtimeStateRoot(): string {
  return path.resolve(process.env.XODDY_STATE_DIR || (
    process.env.NODE_ENV === "production"
      ? "/var/lib/xoddy-ipdr"
      : path.join(process.cwd(), "var", "xoddy-state")
  ));
}
