import { describe, expect, test } from "bun:test";
import { mkdtemp, rm, writeFile, mkdir, realpath, symlink } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  checkPortDisjointness,
  expandPath,
  loadConfig,
  parseConfig,
  WtmConfigError,
  type WtmConfig,
} from "../src/core/config.ts";

const FAKE_HOME = "/home/tester";

function validTomlText(): string {
  return `
[projects.myapp]
repo        = "~/code/myapp"
pool_dir    = "~/code/worktrees"
pool_max    = 5
port_base   = 4000
main_port   = 3000
default_ref = "origin/main"
ticket_re   = "issues?-([0-9]+)"
env_files   = ["web/.env", "web/.env.local"]
setup_cmd   = "cd web && yarn install"
open_cmd    = "open -a Terminal {path}"
handoff_msg = "open an agent here -> /start-ticket {ticket}"
doctor_urls = ["http://localhost:8080/health"]
doctor_env  = { file = "api/.env", var = "AUTHORIZED_PARTIES" }

[global]
ui_port = 9000
`;
}

describe("open_cmds", () => {
  test("a valid open_cmds table loads into openCmds", () => {
    const text = `
[projects.myapp]
repo        = "~/code/myapp"
pool_dir    = "~/code/worktrees"
pool_max    = 5
port_base   = 4000
main_port   = 3000
default_ref = "origin/main"
ticket_re   = "issues?-([0-9]+)"
env_files   = []
setup_cmd   = "yarn install"

[projects.myapp.open_cmds]
code    = "code {path}"
browser = 'open -na "Google Chrome" --args --profile-directory="wtm-slot-{slot}" http://localhost:{port}'
`;
    const config = parseConfig(Bun.TOML.parse(text), { home: FAKE_HOME });
    expect(config.projects.myapp!.openCmds).toEqual({
      code: "code {path}",
      browser: 'open -na "Google Chrome" --args --profile-directory="wtm-slot-{slot}" http://localhost:{port}',
    });
  });

  test("an empty open_cmds table is allowed", () => {
    const text = `
[projects.myapp]
repo        = "~/code/myapp"
pool_dir    = "~/code/worktrees"
pool_max    = 5
port_base   = 4000
main_port   = 3000
default_ref = "origin/main"
ticket_re   = "issues?-([0-9]+)"
env_files   = []
setup_cmd   = "yarn install"

[projects.myapp.open_cmds]
`;
    const config = parseConfig(Bun.TOML.parse(text), { home: FAKE_HOME });
    expect(config.projects.myapp!.openCmds).toEqual({});
  });

  test("absent open_cmds leaves openCmds undefined", () => {
    const text = `
[projects.myapp]
repo        = "~/code/myapp"
pool_dir    = "~/code/worktrees"
pool_max    = 5
port_base   = 4000
main_port   = 3000
default_ref = "origin/main"
ticket_re   = "issues?-([0-9]+)"
env_files   = []
setup_cmd   = "yarn install"
`;
    const config = parseConfig(Bun.TOML.parse(text), { home: FAKE_HOME });
    expect(config.projects.myapp!.openCmds).toBeUndefined();
  });

  test("a non-table open_cmds errors loudly, naming the field", () => {
    const text = `
[projects.myapp]
repo        = "~/code/myapp"
pool_dir    = "~/code/worktrees"
pool_max    = 5
port_base   = 4000
main_port   = 3000
default_ref = "origin/main"
ticket_re   = "issues?-([0-9]+)"
env_files   = []
setup_cmd   = "yarn install"
open_cmds   = "code {path}"
`;
    try {
      parseConfig(Bun.TOML.parse(text), { home: FAKE_HOME });
      throw new Error("expected parseConfig to throw");
    } catch (err) {
      expect(err).toBeInstanceOf(WtmConfigError);
      expect((err as WtmConfigError).message).toContain("projects.myapp.open_cmds");
    }
  });

  test("a non-string open_cmds value errors loudly, naming the entry", () => {
    const text = `
[projects.myapp]
repo        = "~/code/myapp"
pool_dir    = "~/code/worktrees"
pool_max    = 5
port_base   = 4000
main_port   = 3000
default_ref = "origin/main"
ticket_re   = "issues?-([0-9]+)"
env_files   = []
setup_cmd   = "yarn install"

[projects.myapp.open_cmds]
code = 42
`;
    try {
      parseConfig(Bun.TOML.parse(text), { home: FAKE_HOME });
      throw new Error("expected parseConfig to throw");
    } catch (err) {
      expect(err).toBeInstanceOf(WtmConfigError);
      expect((err as WtmConfigError).message).toContain("projects.myapp.open_cmds.code");
    }
  });
});

describe("slot_files", () => {
  const base = `
[projects.myapp]
repo        = "~/code/myapp"
pool_dir    = "~/code/worktrees"
pool_max    = 5
port_base   = 4000
main_port   = 3000
default_ref = "origin/main"
ticket_re   = "issues?-([0-9]+)"
env_files   = []
setup_cmd   = "yarn install"
`;

  test("a valid slot_files array loads into slotFiles, ~ expanded in src", () => {
    const text = `${base}
[[projects.myapp.slot_files]]
path = ".vscode/settings.json"
src  = "~/.config/wtm/templates/myapp-vscode-{slot}.json"

[[projects.myapp.slot_files]]
path = "notes.txt"
src  = "/tpl/shared.txt"
`;
    const config = parseConfig(Bun.TOML.parse(text), { home: FAKE_HOME });
    expect(config.projects.myapp!.slotFiles).toEqual([
      { path: ".vscode/settings.json", src: "/home/tester/.config/wtm/templates/myapp-vscode-{slot}.json" },
      { path: "notes.txt", src: "/tpl/shared.txt" },
    ]);
  });

  test("an empty slot_files array is allowed", () => {
    const text = `${base}
slot_files = []
`;
    const config = parseConfig(Bun.TOML.parse(text), { home: FAKE_HOME });
    expect(config.projects.myapp!.slotFiles).toEqual([]);
  });

  test("absent slot_files leaves slotFiles undefined", () => {
    const config = parseConfig(Bun.TOML.parse(base), { home: FAKE_HOME });
    expect(config.projects.myapp!.slotFiles).toBeUndefined();
  });

  test("a non-array slot_files errors loudly, naming the field", () => {
    const text = `${base}
slot_files = "nope"
`;
    try {
      parseConfig(Bun.TOML.parse(text), { home: FAKE_HOME });
      throw new Error("expected parseConfig to throw");
    } catch (err) {
      expect(err).toBeInstanceOf(WtmConfigError);
      expect((err as WtmConfigError).message).toContain("projects.myapp.slot_files");
    }
  });

  test("a non-table entry errors loudly, naming the index", () => {
    const text = `${base}
slot_files = ["nope"]
`;
    try {
      parseConfig(Bun.TOML.parse(text), { home: FAKE_HOME });
      throw new Error("expected parseConfig to throw");
    } catch (err) {
      expect(err).toBeInstanceOf(WtmConfigError);
      expect((err as WtmConfigError).message).toContain("projects.myapp.slot_files[0]");
    }
  });

  test("missing or empty path/src error loudly, naming the exact field and index", () => {
    const text = `${base}
[[projects.myapp.slot_files]]
path = ".vscode/settings.json"
src  = "/tpl/ok.json"

[[projects.myapp.slot_files]]
path = ""
`;
    try {
      parseConfig(Bun.TOML.parse(text), { home: FAKE_HOME });
      throw new Error("expected parseConfig to throw");
    } catch (err) {
      expect(err).toBeInstanceOf(WtmConfigError);
      const message = (err as WtmConfigError).message;
      expect(message).toContain("projects.myapp.slot_files[1].path");
      expect(message).toContain("projects.myapp.slot_files[1].src");
    }
  });

  test("a cwd-relative src errors, same shape rule as repo/pool_dir", () => {
    const text = `${base}
[[projects.myapp.slot_files]]
path = "a.txt"
src  = "templates/a.txt"
`;
    try {
      parseConfig(Bun.TOML.parse(text), { home: FAKE_HOME });
      throw new Error("expected parseConfig to throw");
    } catch (err) {
      expect(err).toBeInstanceOf(WtmConfigError);
      const message = (err as WtmConfigError).message;
      expect(message).toContain("projects.myapp.slot_files[0].src");
      expect(message).toContain("absolute");
    }
  });
});

describe("parseConfig", () => {
  test("parses a valid config and expands ~ paths", () => {
    const raw = Bun.TOML.parse(validTomlText());
    const config = parseConfig(raw, { home: FAKE_HOME });

    expect(Object.keys(config.projects)).toEqual(["myapp"]);
    const myapp = config.projects.myapp!;
    expect(myapp.repo).toBe("/home/tester/code/myapp");
    expect(myapp.poolDir).toBe("/home/tester/code/worktrees");
    expect(myapp.poolMax).toBe(5);
    expect(myapp.portBase).toBe(4000);
    expect(myapp.mainPort).toBe(3000);
    expect(myapp.defaultRef).toBe("origin/main");
    expect(myapp.ticketRe).toBe("issues?-([0-9]+)");
    expect(myapp.envFiles).toEqual(["web/.env", "web/.env.local"]);
    expect(myapp.setupCmd).toBe("cd web && yarn install");
    expect(myapp.openCmd).toBe("open -a Terminal {path}");
    expect(myapp.doctorUrls).toEqual(["http://localhost:8080/health"]);
    expect(myapp.doctorEnv).toEqual({ file: "api/.env", var: "AUTHORIZED_PARTIES" });
    expect(config.uiPort).toBe(9000);
  });

  test("optional fields (open_cmd, handoff_msg, doctor_urls, doctor_env, [global]) may be omitted", () => {
    const text = `
[projects.myapp]
repo        = "~/code/myapp"
pool_dir    = "~/code/worktrees"
pool_max    = 5
port_base   = 4000
main_port   = 3000
default_ref = "origin/main"
ticket_re   = "issues?-([0-9]+)"
env_files   = ["web/.env"]
setup_cmd   = "yarn install"
`;
    const config = parseConfig(Bun.TOML.parse(text), { home: FAKE_HOME });
    const myapp = config.projects.myapp!;
    expect(myapp.openCmd).toBeUndefined();
    expect(myapp.openCmds).toBeUndefined();
    expect(myapp.slotFiles).toBeUndefined();
    expect(myapp.handoffMsg).toBeUndefined();
    expect(myapp.doctorUrls).toBeUndefined();
    expect(myapp.doctorEnv).toBeUndefined();
    expect(config.uiPort).toBeUndefined();
  });

  test("supports multiple projects with disjoint ranges", () => {
    const text = `
[projects.myapp]
repo        = "~/code/myapp"
pool_dir    = "~/code/worktrees"
pool_max    = 5
port_base   = 4000
main_port   = 3000
default_ref = "origin/main"
ticket_re   = "issues?-([0-9]+)"
env_files   = ["web/.env"]
setup_cmd   = "yarn install"
doctor_urls = []
doctor_env  = { file = "api/.env", var = "AUTHORIZED_PARTIES" }

[projects.otherapp]
repo        = "~/work/otherapp"
pool_dir    = "~/work/otherapp-trees"
pool_max    = 2
port_base   = 4100
main_port   = 3100
default_ref = "origin/main"
ticket_re   = "issue-([0-9]+)"
env_files   = [".env"]
setup_cmd   = "npm install"
doctor_urls = []
doctor_env  = { file = ".env", var = "ALLOWED_ORIGINS" }
`;
    const config = parseConfig(Bun.TOML.parse(text), { home: FAKE_HOME });
    expect(Object.keys(config.projects).sort()).toEqual(["myapp", "otherapp"]);
  });

  test("rejects config with no [projects.*] blocks", () => {
    expect(() => parseConfig(Bun.TOML.parse(""), { home: FAKE_HOME })).toThrow(WtmConfigError);
  });

  test("rejects a non-table config root", () => {
    expect(() => parseConfig(null, { home: FAKE_HOME })).toThrow(WtmConfigError);
    expect(() => parseConfig("nope", { home: FAKE_HOME })).toThrow(WtmConfigError);
  });

  test("errors loudly on missing required fields", () => {
    const text = `
[projects.myapp]
repo = "~/code/myapp"
pool_max = 5
port_base = 4000
main_port = 3000
`;
    try {
      parseConfig(Bun.TOML.parse(text), { home: FAKE_HOME });
      throw new Error("expected parseConfig to throw");
    } catch (err) {
      expect(err).toBeInstanceOf(WtmConfigError);
      const message = (err as WtmConfigError).message;
      expect(message).toContain("pool_dir");
      expect(message).toContain("default_ref");
      expect(message).toContain("ticket_re");
      expect(message).toContain("env_files");
      expect(message).toContain("setup_cmd");
    }
  });

  test("errors on wrong-typed fields", () => {
    const text = `
[projects.myapp]
repo        = "~/code/myapp"
pool_dir    = "~/code/worktrees"
pool_max    = "five"
port_base   = 4000
main_port   = 3000
default_ref = "origin/main"
ticket_re   = "issues?-([0-9]+)"
env_files   = "web/.env"
setup_cmd   = "yarn install"
doctor_urls = []
doctor_env  = { file = "api/.env", var = "AUTHORIZED_PARTIES" }
`;
    try {
      parseConfig(Bun.TOML.parse(text), { home: FAKE_HOME });
      throw new Error("expected parseConfig to throw");
    } catch (err) {
      expect(err).toBeInstanceOf(WtmConfigError);
      const message = (err as WtmConfigError).message;
      expect(message).toContain("pool_max");
      expect(message).toContain("env_files");
    }
  });

  test("rejects non-absolute, non-tilde repo/pool_dir paths, naming the fields", () => {
    const text = `
[projects.myapp]
repo        = "code/myapp"
pool_dir    = "worktrees"
pool_max    = 5
port_base   = 4000
main_port   = 3000
default_ref = "origin/main"
ticket_re   = "issues?-([0-9]+)"
env_files   = []
setup_cmd   = "yarn install"
doctor_urls = []
doctor_env  = { file = "api/.env", var = "AUTHORIZED_PARTIES" }
`;
    try {
      parseConfig(Bun.TOML.parse(text), { home: FAKE_HOME });
      throw new Error("expected parseConfig to throw");
    } catch (err) {
      expect(err).toBeInstanceOf(WtmConfigError);
      const message = (err as WtmConfigError).message;
      expect(message).toContain("projects.myapp.repo");
      expect(message).toContain("projects.myapp.pool_dir");
      expect(message).toContain("absolute");
    }
  });

  test("errors on an invalid ticket_re regular expression", () => {
    const text = `
[projects.myapp]
repo        = "~/code/myapp"
pool_dir    = "~/code/worktrees"
pool_max    = 5
port_base   = 4000
main_port   = 3000
default_ref = "origin/main"
ticket_re   = "issues?-([0-9]+"
env_files   = []
setup_cmd   = "yarn install"
doctor_urls = []
doctor_env  = { file = "api/.env", var = "AUTHORIZED_PARTIES" }
`;
    expect(() => parseConfig(Bun.TOML.parse(text), { home: FAKE_HOME })).toThrow(WtmConfigError);
  });

  test("errors when doctor_env is missing sub-fields", () => {
    const text = `
[projects.myapp]
repo        = "~/code/myapp"
pool_dir    = "~/code/worktrees"
pool_max    = 5
port_base   = 4000
main_port   = 3000
default_ref = "origin/main"
ticket_re   = "issues?-([0-9]+)"
env_files   = []
setup_cmd   = "yarn install"
doctor_urls = []
doctor_env  = { file = "api/.env" }
`;
    try {
      parseConfig(Bun.TOML.parse(text), { home: FAKE_HOME });
      throw new Error("expected parseConfig to throw");
    } catch (err) {
      expect(err).toBeInstanceOf(WtmConfigError);
      expect((err as WtmConfigError).message).toContain("doctor_env.var");
    }
  });

  test("errors on a wrong-typed doctor_urls when present, even though it's optional", () => {
    const text = `
[projects.myapp]
repo        = "~/code/myapp"
pool_dir    = "~/code/worktrees"
pool_max    = 5
port_base   = 4000
main_port   = 3000
default_ref = "origin/main"
ticket_re   = "issues?-([0-9]+)"
env_files   = []
setup_cmd   = "yarn install"
doctor_urls = "http://localhost:8080/health"
`;
    try {
      parseConfig(Bun.TOML.parse(text), { home: FAKE_HOME });
      throw new Error("expected parseConfig to throw");
    } catch (err) {
      expect(err).toBeInstanceOf(WtmConfigError);
      expect((err as WtmConfigError).message).toContain("doctor_urls");
    }
  });
});

describe("checkPortDisjointness", () => {
  function baseProject(overrides: Partial<WtmConfig["projects"][string]> = {}) {
    return {
      name: "myapp",
      repo: "/home/tester/code/myapp",
      poolDir: "/home/tester/code/worktrees",
      poolMax: 5,
      portBase: 4000,
      mainPort: 3000,
      defaultRef: "origin/main",
      ticketRe: "issue-([0-9]+)",
      envFiles: [],
      setupCmd: "true",
      doctorUrls: [],
      doctorEnv: { file: ".env", var: "X" },
      ...overrides,
    };
  }

  test("passes for disjoint ranges", () => {
    const config: WtmConfig = {
      projects: {
        myapp: baseProject(),
        otherapp: baseProject({ name: "otherapp", portBase: 4100, mainPort: 3100, poolMax: 2 }),
      },
      uiPort: 9000,
    };
    expect(() => checkPortDisjointness(config)).not.toThrow();
  });

  test("throws naming both projects when slot ranges overlap", () => {
    const config: WtmConfig = {
      projects: {
        myapp: baseProject({ portBase: 4000, poolMax: 5 }),
        otherapp: baseProject({ name: "otherapp", portBase: 4003, mainPort: 3100, poolMax: 2 }),
      },
    };
    try {
      checkPortDisjointness(config);
      throw new Error("expected checkPortDisjointness to throw");
    } catch (err) {
      expect(err).toBeInstanceOf(WtmConfigError);
      const message = (err as WtmConfigError).message;
      expect(message).toContain("4004");
      expect(message).toContain("myapp");
      expect(message).toContain("otherapp");
    }
  });

  test("throws when a project's own main_port collides with its slot range", () => {
    const config: WtmConfig = {
      projects: {
        myapp: baseProject({ portBase: 4000, poolMax: 5, mainPort: 4003 }),
      },
    };
    expect(() => checkPortDisjointness(config)).toThrow(WtmConfigError);
  });

  test("throws when ui_port collides with a claimed port", () => {
    const config: WtmConfig = {
      projects: { myapp: baseProject({ portBase: 4000, poolMax: 5 }) },
      uiPort: 4002,
    };
    try {
      checkPortDisjointness(config);
      throw new Error("expected checkPortDisjointness to throw");
    } catch (err) {
      expect(err).toBeInstanceOf(WtmConfigError);
      expect((err as WtmConfigError).message).toContain("ui_port");
    }
  });
});

describe("expandPath", () => {
  test("expands ~ and ~/... against the given home", () => {
    expect(expandPath("~", FAKE_HOME)).toBe("/home/tester");
    expect(expandPath("~/code/myapp", FAKE_HOME)).toBe("/home/tester/code/myapp");
  });

  test("leaves absolute paths untouched", () => {
    expect(expandPath("/var/foo", FAKE_HOME)).toBe("/var/foo");
  });

  test("returns non-tilde relative paths unchanged (validation rejects them upstream)", () => {
    expect(expandPath("code/myapp", FAKE_HOME)).toBe("code/myapp");
  });
});

describe("loadConfig", () => {
  test("reads, parses, and validates a real file in a temp dir", async () => {
    const dir = await mkdtemp(join(tmpdir(), "wtm-config-test-"));
    try {
      const configPath = join(dir, "config.toml");
      await writeFile(configPath, validTomlText());
      const config = await loadConfig(configPath);
      expect(Object.keys(config.projects)).toEqual(["myapp"]);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  test("throws WtmConfigError when the file is missing", async () => {
    const dir = await mkdtemp(join(tmpdir(), "wtm-config-test-"));
    try {
      await expect(loadConfig(join(dir, "nope.toml"))).rejects.toThrow(WtmConfigError);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  test("throws WtmConfigError on malformed TOML", async () => {
    const dir = await mkdtemp(join(tmpdir(), "wtm-config-test-"));
    try {
      const configPath = join(dir, "config.toml");
      await writeFile(configPath, "this is not [ valid toml");
      await expect(loadConfig(configPath)).rejects.toThrow(WtmConfigError);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  test("throws WtmConfigError when loaded config has overlapping ports", async () => {
    const dir = await mkdtemp(join(tmpdir(), "wtm-config-test-"));
    try {
      const configPath = join(dir, "config.toml");
      const text = `
[projects.a]
repo = "~/code/a"
pool_dir = "~/code/a-trees"
pool_max = 5
port_base = 4000
main_port = 3000
default_ref = "origin/main"
ticket_re = "issue-([0-9]+)"
env_files = []
setup_cmd = "true"
doctor_urls = []
doctor_env = { file = ".env", var = "X" }

[projects.b]
repo = "~/code/b"
pool_dir = "~/code/b-trees"
pool_max = 5
port_base = 4002
main_port = 3001
default_ref = "origin/main"
ticket_re = "issue-([0-9]+)"
env_files = []
setup_cmd = "true"
doctor_urls = []
doctor_env = { file = ".env", var = "X" }
`;
      await writeFile(configPath, text);
      await expect(loadConfig(configPath)).rejects.toThrow(WtmConfigError);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  test("canonicalizes existing repo/pool_dir through symlinks; leaves missing dirs as-is", async () => {
    const dir = await mkdtemp(join(tmpdir(), "wtm-config-test-"));
    try {
      const realRepo = join(dir, "real-repo");
      await mkdir(realRepo);
      const linkRepo = join(dir, "link-repo");
      await symlink(realRepo, linkRepo);
      const missingPool = join(dir, "does-not-exist-trees");

      const configPath = join(dir, "config.toml");
      await writeFile(
        configPath,
        `
[projects.myapp]
repo = "${linkRepo}"
pool_dir = "${missingPool}"
pool_max = 5
port_base = 4000
main_port = 3000
default_ref = "origin/main"
ticket_re = "issue-([0-9]+)"
env_files = []
setup_cmd = "true"
doctor_urls = []
doctor_env = { file = ".env", var = "X" }
`,
      );

      const config = await loadConfig(configPath);
      const myapp = config.projects.myapp!;
      // The symlinked repo path resolves to the real dir (compare against
      // realpath of the target, since tmpdir itself may sit behind a symlink,
      // e.g. /tmp -> /private/tmp on macOS).
      expect(myapp.repo).toBe(await realpath(realRepo));
      expect(myapp.repo).not.toBe(linkRepo);
      // The nonexistent pool_dir is left exactly as configured.
      expect(myapp.poolDir).toBe(missingPool);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});
