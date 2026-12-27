import { chmodSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  MCP_CONFIG_MAX_BYTES,
  MCP_MAX_LIST_PAGES,
  MCP_MAX_SERVERS,
  MCP_MAX_TOOLS_TOTAL,
  MCP_MAX_TOOL_OUTPUT_BYTES,
  McpConfigError,
  builtinDefaultMcpConfig,
  loadMcpConfig,
  parseMcpConfigText,
  type McpStdioServerConfig,
} from "../../src/mcp/config.js";

const dirs: string[] = [];
function tmp(): string {
  const d = mkdtempSync(join(tmpdir(), "vanta-mcp-config-"));
  dirs.push(d);
  return d;
}
afterEach(() => {
  while (dirs.length) rmSync(dirs.pop()!, { recursive: true, force: true });
});

function writeCfg(content: string | Uint8Array, mode = 0o600, name = "mcp.json"): string {
  const p = join(tmp(), name);
  writeFileSync(p, content, { mode });
  chmodSync(p, mode);
  return p;
}

function codeOf(fn: () => unknown): string {
  try {
    fn();
  } catch (err) {
    if (err instanceof McpConfigError) return err.code;
    throw err;
  }
  throw new Error("expected McpConfigError");
}

const VALID = {
  version: 1,
  servers: [
    { id: "vanta-time", builtin: "vanta-time", tools: { get_time: { riskLevel: 0, idempotent: true } } },
    {
      id: "notes",
      transport: "stdio",
      command: "/usr/bin/node",
      args: ["server.js"],
      cwd: "srv",
      envPassthrough: ["NOTES_API_TOKEN"],
      required: false,
      startupTimeoutMs: 5000,
      callTimeoutMs: 2000,
      tools: { read_note: { riskLevel: 0 }, append_note: { riskLevel: 1, idempotent: false } },
    },
  ],
};

describe("MCP Stage M1 config loader", () => {
  it("exports the shared Pi limit constants", () => {
    expect(MCP_CONFIG_MAX_BYTES).toBe(65_536);
    expect(MCP_MAX_SERVERS).toBe(8);
    expect(MCP_MAX_LIST_PAGES).toBe(16);
    expect(MCP_MAX_TOOLS_TOTAL).toBe(256);
    expect(MCP_MAX_TOOL_OUTPUT_BYTES).toBe(65_536);
  });

  it("unset VANTA_MCP_CONFIG returns the built-in vanta-time default", () => {
    const cfg = loadMcpConfig({});
    expect(cfg.source).toBe("builtin-default");
    expect(cfg.path).toBeNull();
    expect(cfg.servers).toHaveLength(1);
    expect(cfg.servers[0]).toMatchObject({
      kind: "builtin",
      id: "vanta-time",
      enabled: true,
      required: true,
      tools: { get_time: { riskLevel: 0, idempotent: true } },
    });
    expect(builtinDefaultMcpConfig()).toEqual(cfg);
  });

  it("loads a valid config file and applies defaults", () => {
    const p = writeCfg(JSON.stringify(VALID));
    const cfg = loadMcpConfig({ VANTA_MCP_CONFIG: p });
    expect(cfg.source).toBe("file");
    expect(cfg.path).toBe(p);
    expect(cfg.servers).toHaveLength(2);
    const notes = cfg.servers[1] as McpStdioServerConfig;
    expect(notes).toMatchObject({
      kind: "stdio",
      transport: "stdio",
      command: "/usr/bin/node",
      args: ["server.js"],
      envPassthrough: ["NOTES_API_TOKEN"],
      enabled: true,
      required: false,
      startupTimeoutMs: 5000,
      callTimeoutMs: 2000,
    });
    expect(notes.cwd).toBe(join(p, "..", "srv"));
    expect(notes.tools.read_note).toEqual({ riskLevel: 0, idempotent: false });
    expect(cfg.servers[0]).toMatchObject({ enabled: true, required: true, startupTimeoutMs: 10_000 });
  });

  it("resolves a relative VANTA_MCP_CONFIG against the given cwd", () => {
    const p = writeCfg(JSON.stringify(VALID));
    const cfg = loadMcpConfig({ VANTA_MCP_CONFIG: "mcp.json" }, join(p, ".."));
    expect(cfg.path).toBe(p);
  });

  it("set-but-missing, empty, or invalid VANTA_MCP_CONFIG fails loudly (no fallback)", () => {
    expect(codeOf(() => loadMcpConfig({ VANTA_MCP_CONFIG: join(tmp(), "missing.json") }))).toBe("not_found");
    expect(codeOf(() => loadMcpConfig({ VANTA_MCP_CONFIG: "" }))).toBe("not_found");
    const bad = writeCfg("{ not json");
    expect(codeOf(() => loadMcpConfig({ VANTA_MCP_CONFIG: bad }))).toBe("invalid_json");
  });

  it("accepts a file of exactly 64 KiB and rejects 64 KiB + 1", () => {
    const body = JSON.stringify({ version: 1, servers: [] });
    const exact = body + " ".repeat(MCP_CONFIG_MAX_BYTES - Buffer.byteLength(body));
    expect(Buffer.byteLength(exact)).toBe(MCP_CONFIG_MAX_BYTES);
    expect(loadMcpConfig({ VANTA_MCP_CONFIG: writeCfg(exact) }).servers).toEqual([]);
    expect(codeOf(() => loadMcpConfig({ VANTA_MCP_CONFIG: writeCfg(exact + " ") }))).toBe("too_large");
  });

  it("rejects duplicate JSON keys via parseStrictJson", () => {
    expect(codeOf(() => parseMcpConfigText('{"version":1,"version":1,"servers":[]}'))).toBe("invalid_json");
    expect(
      codeOf(() =>
        parseMcpConfigText(
          '{"version":1,"servers":[{"id":"a","command":"x","tools":{"t":{"riskLevel":0,"riskLevel":4}}}]}',
        ),
      ),
    ).toBe("invalid_json");
  });

  it("rejects unknown keys at top, server, and tool level", () => {
    expect(codeOf(() => parseMcpConfigText('{"version":1,"servers":[],"autonomy":4}'))).toBe("invalid_schema");
    expect(codeOf(() => parseMcpConfigText('{"version":1,"servers":[{"id":"a","command":"x","shell":true}]}'))).toBe("invalid_schema");
    expect(
      codeOf(() => parseMcpConfigText('{"version":1,"servers":[{"id":"a","command":"x","tools":{"t":{"risklevel":0}}}]}')),
    ).toBe("invalid_schema");
    expect(
      codeOf(() => parseMcpConfigText('{"version":1,"servers":[{"id":"a","command":"x","tools":{"t":{"riskLevel":0,"allow":true}}}]}')),
    ).toBe("invalid_schema");
  });

  it("rejects wrong or missing version and non-object top level", () => {
    expect(codeOf(() => parseMcpConfigText('{"version":2,"servers":[]}'))).toBe("invalid_schema");
    expect(codeOf(() => parseMcpConfigText('{"version":"1","servers":[]}'))).toBe("invalid_schema");
    expect(codeOf(() => parseMcpConfigText('{"servers":[]}'))).toBe("invalid_schema");
    expect(codeOf(() => parseMcpConfigText("[]"))).toBe("invalid_schema");
    expect(codeOf(() => parseMcpConfigText('{"version":1}'))).toBe("invalid_schema");
  });

  it("rejects non-stdio transports", () => {
    for (const tr of ["http", "sse", "streamable-http", "ws"]) {
      expect(codeOf(() => parseMcpConfigText(JSON.stringify({ version: 1, servers: [{ id: "a", transport: tr, command: "x" }] })))).toBe(
        "invalid_schema",
      );
    }
  });

  it("rejects group- or world-writable files", () => {
    for (const mode of [0o620, 0o602, 0o666, 0o660, 0o622]) {
      const p = writeCfg(JSON.stringify(VALID), mode);
      expect(codeOf(() => loadMcpConfig({ VANTA_MCP_CONFIG: p })), mode.toString(8)).toBe("writable_by_others");
    }
    expect(loadMcpConfig({ VANTA_MCP_CONFIG: writeCfg(JSON.stringify(VALID), 0o644) }).source).toBe("file");
  });

  it("rejects symlinks and non-regular files", () => {
    const target = writeCfg(JSON.stringify(VALID));
    const link = join(tmp(), "link.json");
    symlinkSync(target, link);
    expect(codeOf(() => loadMcpConfig({ VANTA_MCP_CONFIG: link }))).toBe("symlink");
    const d = join(tmp(), "dir.json");
    mkdirSync(d);
    expect(codeOf(() => loadMcpConfig({ VANTA_MCP_CONFIG: d }))).toBe("not_regular_file");
  });

  it("rejects invalid UTF-8", () => {
    const p = writeCfg(new Uint8Array([0x7b, 0xff, 0x7d]));
    expect(codeOf(() => loadMcpConfig({ VANTA_MCP_CONFIG: p }))).toBe("invalid_encoding");
  });

  it("validates local risk bounds and defaults idempotent to false", () => {
    const mk = (risk: unknown, idem?: unknown) =>
      JSON.stringify({
        version: 1,
        servers: [{ id: "a", command: "x", tools: { t: { riskLevel: risk, ...(idem !== undefined ? { idempotent: idem } : {}) } } }],
      });
    for (const r of [0, 1, 2, 3, 4]) {
      expect((parseMcpConfigText(mk(r)).servers[0]!.tools.t as { riskLevel: number }).riskLevel).toBe(r);
    }
    for (const r of [-1, 5, 1.5, "1", null, true]) {
      expect(codeOf(() => parseMcpConfigText(mk(r))), String(r)).toBe("invalid_schema");
    }
    expect(codeOf(() => parseMcpConfigText('{"version":1,"servers":[{"id":"a","command":"x","tools":{"t":{}}}]}'))).toBe("invalid_schema");
    expect(parseMcpConfigText(mk(2)).servers[0]!.tools.t!.idempotent).toBe(false);
    expect(parseMcpConfigText(mk(2, true)).servers[0]!.tools.t!.idempotent).toBe(true);
    expect(codeOf(() => parseMcpConfigText(mk(2, "yes")))).toBe("invalid_schema");
  });

  it("treats __proto__ tool names as ordinary data", () => {
    const cfg = parseMcpConfigText('{"version":1,"servers":[{"id":"a","command":"x","tools":{"__proto__":{"riskLevel":1}}}]}');
    expect(Object.keys(cfg.servers[0]!.tools)).toEqual(["__proto__"]);
    expect(({} as Record<string, unknown>).riskLevel).toBeUndefined();
  });

  it("rejects cross-server tool name collisions and duplicate server ids", () => {
    const collide = {
      version: 1,
      servers: [
        { id: "a", command: "x", tools: { search: { riskLevel: 0 } } },
        { id: "b", command: "y", tools: { search: { riskLevel: 3 } } },
      ],
    };
    expect(codeOf(() => parseMcpConfigText(JSON.stringify(collide)))).toBe("invalid_schema");
    const disabled = { ...collide, servers: [collide.servers[0], { ...collide.servers[1], enabled: false }] };
    expect(parseMcpConfigText(JSON.stringify(disabled)).servers).toHaveLength(2);
    const dup = { version: 1, servers: [{ id: "a", command: "x" }, { id: "a", command: "y" }] };
    expect(codeOf(() => parseMcpConfigText(JSON.stringify(dup)))).toBe("invalid_schema");
  });

  it("rejects more than 8 servers and accepts exactly 8", () => {
    const mk = (n: number) => JSON.stringify({ version: 1, servers: Array.from({ length: n }, (_, i) => ({ id: "s" + i, command: "x" })) });
    expect(parseMcpConfigText(mk(8)).servers).toHaveLength(8);
    expect(codeOf(() => parseMcpConfigText(mk(9)))).toBe("invalid_schema");
  });

  it("rejects dangerous envPassthrough names and invalid names", () => {
    const mk = (names: unknown) => JSON.stringify({ version: 1, servers: [{ id: "a", command: "x", envPassthrough: names }] });
    for (const n of [
      "LD_PRELOAD",
      "LD_LIBRARY_PATH",
      "DYLD_INSERT_LIBRARIES",
      "NODE_OPTIONS",
      "NODE_EXTRA_CA_CERTS",
      "PYTHONPATH",
      "PYTHONSTARTUP",
      "BASH_ENV",
      "ENV",
      "IFS",
      "SHELLOPTS",
      "PATH",
      "VANTA_AUTONOMY_LEVEL",
      "ld_preload",
    ]) {
      expect(codeOf(() => parseMcpConfigText(mk([n]))), n).toBe("invalid_schema");
    }
    for (const n of ["", "1ABC", "A=B", "A B"]) {
      expect(codeOf(() => parseMcpConfigText(mk([n]))), n).toBe("invalid_schema");
    }
    expect(codeOf(() => parseMcpConfigText(mk(["TOKEN", "TOKEN"])))).toBe("invalid_schema");
    expect(codeOf(() => parseMcpConfigText(mk("TOKEN")))).toBe("invalid_schema");
    expect((parseMcpConfigText(mk(["NOTES_API_TOKEN", "GITHUB_TOKEN"])).servers[0] as McpStdioServerConfig).envPassthrough).toEqual([
      "NOTES_API_TOKEN",
      "GITHUB_TOKEN",
    ]);
  });

  it("rejects literal env maps and inline secret fields", () => {
    expect(codeOf(() => parseMcpConfigText('{"version":1,"servers":[{"id":"a","command":"x","env":{"MODE":"ro"}}]}'))).toBe("invalid_schema");
    expect(codeOf(() => parseMcpConfigText('{"version":1,"servers":[{"id":"a","command":"x","env":{"API_TOKEN":"abc"}}]}'))).toBe(
      "invalid_schema",
    );
    expect(codeOf(() => parseMcpConfigText('{"version":1,"servers":[{"id":"a","command":"x","apiKey":"abc"}]}'))).toBe("invalid_schema");
  });

  it("validates builtin marker, command, timeouts and booleans", () => {
    expect(codeOf(() => parseMcpConfigText('{"version":1,"servers":[{"id":"a","builtin":"other"}]}'))).toBe("invalid_schema");
    expect(codeOf(() => parseMcpConfigText('{"version":1,"servers":[{"id":"a","builtin":"vanta-time","command":"x"}]}'))).toBe("invalid_schema");
    expect(codeOf(() => parseMcpConfigText('{"version":1,"servers":[{"id":"a"}]}'))).toBe("invalid_schema");
    expect(codeOf(() => parseMcpConfigText('{"version":1,"servers":[{"id":"A","command":"x"}]}'))).toBe("invalid_schema");
    expect(codeOf(() => parseMcpConfigText('{"version":1,"servers":[{"id":"a","command":"x","startupTimeoutMs":10}]}'))).toBe("invalid_schema");
    expect(codeOf(() => parseMcpConfigText('{"version":1,"servers":[{"id":"a","command":"x","startupTimeoutMs":60001}]}'))).toBe("invalid_schema");
    expect(codeOf(() => parseMcpConfigText('{"version":1,"servers":[{"id":"a","command":"x","enabled":"yes"}]}'))).toBe("invalid_schema");
    expect(codeOf(() => parseMcpConfigText('{"version":1,"servers":[{"id":"a","command":"x","args":[1]}]}'))).toBe("invalid_schema");
  });

  it("returns deep-frozen config objects", () => {
    const cfg = parseMcpConfigText(JSON.stringify(VALID));
    const frozen = (v: unknown): boolean =>
      v === null || typeof v !== "object" || (Object.isFrozen(v) && Object.values(v as object).every(frozen));
    expect(frozen(cfg)).toBe(true);
    expect(frozen(builtinDefaultMcpConfig())).toBe(true);
    expect(() => {
      (cfg.servers as unknown as unknown[]).push({});
    }).toThrow();
  });
});
