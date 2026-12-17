import test from "node:test";
import assert from "node:assert/strict";
import { entityLaunchChoice } from "../ui/entity-launch.ts";
const profiles = [
  {
    id: ".codex-local",
    engine: "codex",
    hasLogin: true,
    local: true,
    model: "local-model",
  },
  { id: ".codex-one", engine: "codex", hasLogin: true, model: "server-model" },
  { id: ".codex-two", engine: "codex", hasLogin: true, model: "other-model" },
];
const spec = {
  defaultEngine: "claude",
  engines: {
    claude: { sessionId: "old-claude", profile: ".claude", model: "fable" },
    codex: { sessionId: "", profile: "", model: "" },
  },
};
test("missing Claude account offers a working Codex account without changing the old binding", () => {
  const before = JSON.stringify(spec);
  const choice = entityLaunchChoice(spec, profiles);
  assert.equal(choice.engine, "codex");
  assert.equal(choice.profile, ".codex-one");
  assert.equal(choice.model, "server-model");
  assert.match(choice.notice, /Claude/);
  assert.equal(JSON.stringify(spec), before);
});
test("last engine and bound account take precedence; local models are never accidental fallbacks", () => {
  const value = {
    ...spec,
    lastEngine: "codex",
    engines: {
      ...spec.engines,
      codex: { profile: ".codex-two", model: "bound-model" },
    },
  };
  assert.equal(entityLaunchChoice(value, profiles).profile, ".codex-two");
  assert.equal(entityLaunchChoice(value, profiles).model, "bound-model");
  value.engines.codex.profile = ".codex-local";
  assert.equal(entityLaunchChoice(value, profiles).model, "local-model");
  assert.equal(
    entityLaunchChoice(
      spec,
      profiles.filter((p) => p.local),
    ).profile,
    "",
  );
});
test("available requested engine is preserved; logged-out accounts are excluded", () => {
  const all = [
    ...profiles,
    { id: ".claude", engine: "claude", hasLogin: true, model: "" },
  ];
  assert.equal(entityLaunchChoice(spec, all, "claude").profile, ".claude");
  all.at(-1)!.hasLogin = false;
  assert.equal(entityLaunchChoice(spec, all, "claude").engine, "codex");
});
test("missing local binding cannot pass its model ID to a cloud fallback", () => {
  const value = {
    ...spec,
    defaultEngine: "codex",
    engines: {
      ...spec.engines,
      codex: { profile: ".codex-gone-local", model: "qwen-local" },
    },
  };
  assert.equal(entityLaunchChoice(value, profiles).model, "server-model");
  assert.equal(entityLaunchChoice(value, []).profile, "");
  assert.equal(entityLaunchChoice(value, []).model, "");
});
