import { test } from "node:test";
import assert from "node:assert/strict";
import { parseLoadoutConfig, resolveDefaultProfile, resolveStartupProfile, type ProfilesFile } from "../index.ts";

const file: ProfilesFile = {
  defaultProfile: "explore",
  dirPresets: { "proj-a": "explore", "proj-b": "modify" },
  profiles: {
    explore: { enabledTools: ["read", "grep"], enabledSkills: ["brainstorming"], updatedAt: "" },
    modify: { enabledTools: ["bash", "edit"], enabledSkills: [], updatedAt: "" },
  },
};

test("parseLoadoutConfig: ignores unknown namespaces", () => {
  assert.deepEqual(parseLoadoutConfig('{"overrides":{"x":1},"prompt":{"y":2}}'), {});
});

test("parseLoadoutConfig: returns empty on invalid json", () => {
  assert.deepEqual(parseLoadoutConfig("not json"), {});
});

test("parseLoadoutConfig: returns empty on wrong types", () => {
  assert.deepEqual(parseLoadoutConfig('{"version":"1","overrides":{"tools":[]}}'), {});
});

test("resolveStartupProfile: dirPresets hit by basename", () => {
  assert.deepEqual(resolveStartupProfile("proj-b", file), {
    name: "modify",
    tools: ["bash", "edit"],
    skills: [],
  });
});

test("resolveStartupProfile: dirPresets miss returns undefined", () => {
  assert.equal(resolveStartupProfile("other", file), undefined);
});

test("resolveStartupProfile: dirPresets pointing to missing profile returns undefined", () => {
  const bad = { ...file, dirPresets: { "proj-a": "ghost" } };
  assert.equal(resolveStartupProfile("proj-a", bad), undefined);
});

test("resolveStartupProfile: empty dirPresets file returns undefined", () => {
  assert.equal(resolveStartupProfile("proj-a", { profiles: {} }), undefined);
});

test("resolveDefaultProfile: valid defaultProfile returns profile content", () => {
  assert.deepEqual(resolveDefaultProfile(file, undefined), {
    name: "explore",
    tools: ["read", "grep"],
    skills: ["brainstorming"],
  });
});

test("resolveDefaultProfile: no defaultProfile returns undefined", () => {
  assert.equal(resolveDefaultProfile({ profiles: {} }, undefined), undefined);
});

test("resolveDefaultProfile: defaultProfile pointing to missing profile returns undefined", () => {
  assert.equal(resolveDefaultProfile({ defaultProfile: "ghost", profiles: {} }, undefined), undefined);
});

test("resolveDefaultProfile: stored profileName skips default (explicit save wins)", () => {
  assert.equal(resolveDefaultProfile(file, "modify"), undefined);
});
