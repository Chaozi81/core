import { test } from "node:test";
import assert from "node:assert/strict";
import { filterSkillPrompt } from "../index.ts";

function skill(name: string) {
  return {
    name,
    description: `desc for ${name}`,
    filePath: `/skills/${name}/SKILL.md`,
    baseDir: `/skills/${name}`,
    sourceInfo: { source: "local", scope: "user", baseDir: `/skills/${name}` },
  };
}

const ALL = [skill("alpha"), skill("beta"), skill("gamma")];

function promptWithStandardBlock(skillNames: string[]): string {
  const block = skillNames
    .map(
      (n) =>
        `  <skill>\n    <name>${n}</name>\n    <description>desc for ${n}</description>\n    <location>/skills/${n}/SKILL.md</location>\n  </skill>`,
    )
    .join("\n");
  return [
    "You are an expert coding assistant.",
    "",
    "The following skills provide specialized instructions for specific tasks.",
    "Use the read tool to load a skill's file when the task matches its description.",
    "",
    "<available_skills>",
    block,
    "</available_skills>",
    "",
    "Current working directory: /root",
  ].join("\n");
}

function promptWithoutBlock(): string {
  return [
    "You are an expert coding assistant.",
    "",
    "Current working directory: /root",
  ].join("\n");
}

test("filterSkillPrompt: block exists + partial enable → replaces with filtered skills only", () => {
  const prompt = promptWithStandardBlock(["alpha", "beta", "gamma"]);
  const result = filterSkillPrompt(prompt, ALL, new Set(["alpha", "beta"]));
  assert.ok(result !== undefined);
  assert.ok(result.includes("<name>alpha</name>"));
  assert.ok(result.includes("<name>beta</name>"));
  assert.ok(!result.includes("<name>gamma</name>"));
  assert.ok(result.includes("</available_skills>"));
});

test("filterSkillPrompt: block exists + all enabled → returns undefined (no intervention)", () => {
  const prompt = promptWithStandardBlock(["alpha", "beta", "gamma"]);
  const result = filterSkillPrompt(prompt, ALL, new Set(["alpha", "beta", "gamma"]));
  assert.equal(result, undefined);
});

test("filterSkillPrompt: no block (read disabled) + partial enable → injects block before CWD anchor", () => {
  const result = filterSkillPrompt(promptWithoutBlock(), ALL, new Set(["alpha"]));
  assert.ok(result !== undefined);
  const cwdIndex = result.indexOf("Current working directory: /root");
  const blockIndex = result.indexOf("<available_skills>");
  assert.ok(blockIndex > -1);
  assert.ok(blockIndex < cwdIndex);
  assert.ok(result.includes("<name>alpha</name>"));
  assert.ok(!result.includes("<name>beta</name>"));
});

test("filterSkillPrompt: no block + no CWD anchor (custom prompt) → appends to end", () => {
  const prompt = "custom prompt without cwd line";
  const result = filterSkillPrompt(prompt, ALL, new Set(["alpha", "beta", "gamma"]));
  assert.ok(result !== undefined);
  assert.ok(result.startsWith(prompt));
  assert.ok(result.endsWith("</available_skills>"));
});

test("filterSkillPrompt: empty skills list → returns undefined", () => {
  assert.equal(filterSkillPrompt(promptWithoutBlock(), [], new Set()), undefined);
  assert.equal(filterSkillPrompt(promptWithStandardBlock(["alpha"]), [], new Set()), undefined);
});

test("filterSkillPrompt: all skills disabled + no block → returns undefined", () => {
  assert.equal(filterSkillPrompt(promptWithoutBlock(), ALL, new Set()), undefined);
});
