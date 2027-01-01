import { describe, expect, test } from "bun:test";
import { goalOwner, registeredChat } from "./supervisor-register";

const NOW = Date.parse("2027-01-01T20:00:00.000Z");
const HOLDER = "c9f33917-7e06-4208-9e55-1adc88d3d860";
const HOOKS_HOLDER = "41acaad3-4b4f-4035-b461-b6565e1cb89b";
const SUPERVISOR_SUPERVISOR_AREA = "supervisor-supervisor";
const CONDUCTOR_COORDINATOR_AREA = "conductor-coordinator";

function activeRow(holder: string, app: "grok" = "grok") {
  return {
    holder,
    app,
    phase: "active" as const,
    since: "2027-01-01T19:48:12.160Z",
    log: ["enrolled"],
  };
}

/** One canonical public chat title per owners.json area key (Jan 2027 fleet). */
const CHAT_BY_AREA: Record<string, string> = {
  rules: "Rules supervisor",
  "tests-ci": "Tests and CI supervisor",
  gitops: "GitOps supervisor",
  conductor: "Conductor supervisor",
  [CONDUCTOR_COORDINATOR_AREA]: "Conductor coordinator",
  "conductor-ui": "Conductor UI",
  "conductor-service-planning": "Conductor service planning — pace and priorities",
  "local-production": "Local production supervisor",
  database: "Database supervisor",
  reviewer: "Reviewer supervisor",
  benchmarks: "Benchmarks supervisor",
  design: "Design supervisor",
  "product-design": "Product design experiment",
  "engineering-review": "Engineering review supervisor",
  "change-provenance": "Change provenance",
  handover: "Handover supervisor",
  remote: "Remote supervisor",
  mesh: "Mesh Supervisor",
  hooks: "Hooks supervisor",
  asks: "Asks supervisor",
  memory: "Memory supervisor",
  "token-efficiency": "Token efficiency supervisor",
  [SUPERVISOR_SUPERVISOR_AREA]: "Supervisor supervisor",
};

const ENROLLED_SUPPORT_AREAS = [
  "hooks",
  "asks",
  "memory",
  "token-efficiency",
  SUPERVISOR_SUPERVISOR_AREA,
  "conductor-ui",
  CONDUCTOR_COORDINATOR_AREA,
  "conductor-service-planning",
] as const;

function chatFor(area: string): string {
  const chat = CHAT_BY_AREA[area];
  if (!chat) throw new Error(`missing chat for ${area}`);
  return chat;
}

describe("supervisor register chat map", () => {
  const LIVE_EMOJI_TITLES = [
    "📜 Rules supervisor",
    "🧪 Tests and CI supervisor",
    "🐙 GitOps supervisor",
    "🎼 Conductor supervisor",
    "🧭 Conductor coordinator",
    "🖥️ Conductor UI",
    "📋 Conductor service planning — pace and priorities",
    "🚀 Local production supervisor",
    "🗄️ Database supervisor",
    "🔎 Reviewer supervisor",
    "⏱️ Benchmarks supervisor",
    "🎨 Design supervisor",
    "🧩 Product design experiment",
    "📐 Engineering review supervisor",
    "🧬 Change provenance",
    "🤝 Handover supervisor",
    "☁️ Remote supervisor",
    "🕸️ Mesh Supervisor",
    "🪝 Hooks supervisor",
    "💬 Asks supervisor",
    "🧠 Memory supervisor",
    "🪙 Token efficiency supervisor",
    "🎛️ Supervisor supervisor",
  ] as const;

  test("registeredChat accepts every emoji-prefixed live session title", () => {
    expect(LIVE_EMOJI_TITLES).toHaveLength(23);
    for (const title of LIVE_EMOJI_TITLES) {
      expect(registeredChat(title)).toBe(true);
    }
    expect(goalOwner({ hooks: activeRow(HOOKS_HOLDER) }, "🪝 Hooks supervisor", NOW)?.app).toBe(
      "grok"
    );
  });

  test("registeredChat rejects partial slug-like names", () => {
    expect(registeredChat("Rules")).toBe(false);
    expect(registeredChat("hooks")).toBe(false);
    expect(registeredChat("supervisor-supervisor")).toBe(false);
  });

  test("registeredChat accepts legacy and live titles for renamed supervisors", () => {
    expect(registeredChat("Product design supervisor")).toBe(true);
    expect(registeredChat(chatFor("product-design"))).toBe(true);
    expect(registeredChat("Change provenance supervisor")).toBe(true);
    expect(registeredChat(chatFor("change-provenance"))).toBe(true);
  });

  test("registeredChat accepts newly enrolled grok support areas", () => {
    for (const area of ENROLLED_SUPPORT_AREAS) {
      expect(registeredChat(chatFor(area))).toBe(true);
    }
  });

  test("chat map lists a public title for every owners.json area slug", () => {
    expect(Object.keys(CHAT_BY_AREA)).toHaveLength(23);
    for (const chat of Object.values(CHAT_BY_AREA)) {
      expect(registeredChat(chat)).toBe(true);
    }
  });

  test("goalOwner resolves grok holders for hooks mesh and remote", () => {
    const register = {
      hooks: activeRow(HOOKS_HOLDER),
      mesh: activeRow("515e25e3-43af-4e8f-961f-a4527f283208"),
      remote: activeRow("f48686df-84d3-4382-a519-c6d9d0b368f9"),
    };
    expect(goalOwner(register, chatFor("hooks"), NOW)?.holder).toBe(HOOKS_HOLDER);
    expect(goalOwner(register, chatFor("mesh"), NOW)?.holder).toBe(
      "515e25e3-43af-4e8f-961f-a4527f283208"
    );
    expect(goalOwner(register, chatFor("remote"), NOW)?.holder).toBe(
      "f48686df-84d3-4382-a519-c6d9d0b368f9"
    );
  });

  test("goalOwner resolves supervisor-supervisor holder from register", () => {
    const register = {
      [SUPERVISOR_SUPERVISOR_AREA]: activeRow(HOLDER),
    };
    const owner = goalOwner(register, chatFor(SUPERVISOR_SUPERVISOR_AREA), NOW);
    expect(owner).toEqual({
      area: SUPERVISOR_SUPERVISOR_AREA,
      app: "grok",
      holder: HOLDER,
      since: "2027-01-01T19:48:12.160Z",
    });
  });

  test("goalOwner keeps conductor and conductor-coordinator distinct", () => {
    const register = {
      conductor: activeRow("cd53bcd3-eb29-4a3e-8a13-f3d7b636b61b"),
      [CONDUCTOR_COORDINATOR_AREA]: activeRow("8de39887-d6cb-4ddb-8617-adf4d5690d1d"),
    };
    expect(goalOwner(register, chatFor("conductor"), NOW)?.area).toBe("conductor");
    expect(goalOwner(register, chatFor(CONDUCTOR_COORDINATOR_AREA), NOW)?.area).toBe(
      CONDUCTOR_COORDINATOR_AREA
    );
  });
});
