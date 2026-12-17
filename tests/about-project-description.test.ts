import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import { randomUUID } from "node:crypto";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { projectSnapshot } from "../src/catalog.ts";
import type { Config } from "../src/config.ts";
import { ProjectOverview } from "../ui/projects.tsx";

function makeFixture(passportDescription: string, mapDescription: string) {
  const root = fs.mkdtempSync(path.join(process.env.TEMP || os.tmpdir(), "aw-about-proj-"));
  const cfg = {
    runtime: path.join(root, "runtime"),
    work: path.join(root, "work"),
    cache: path.join(root, "cache"),
    projects: path.join(root, "projects"),
    userRoot: path.join(root, "profiles"),
    kit: path.join(root, "kit"),
  } as Config;
  for (const dir of Object.values(cfg)) fs.mkdirSync(dir, { recursive: true });
  const projectDir = path.join(cfg.projects, "Demo");
  fs.mkdirSync(path.join(projectDir, ".cohavero"), { recursive: true });
  fs.writeFileSync(
    path.join(projectDir, ".cohavero", "project.json"),
    JSON.stringify({
      schemaVersion: 1,
      projectId: randomUUID(),
      name: "Demo",
      description: passportDescription,
      revision: 1,
    }),
  );
  fs.writeFileSync(
    path.join(cfg.projects, "PROJECT-MAP.md"),
    `| [[Projects/Demo/Handoff\\|Demo]] | 🟢 | ${mapDescription} | \`Handoff.md\` |\n`,
  );
  fs.writeFileSync(path.join(projectDir, "Handoff.md"), "# Demo\n");
  return cfg;
}

test("projectSnapshot falls back to PROJECT-MAP description when passport description is empty", () => {
  const emptyPassport = makeFixture("", "Cohavero orchestration, requirements, priorities");
  assert.equal(
    projectSnapshot(emptyPassport).projects[0].description,
    "Cohavero orchestration, requirements, priorities",
  );

  const whitespacePassport = makeFixture("   \n  ", "fallback scope");
  assert.equal(projectSnapshot(whitespacePassport).projects[0].description, "fallback scope");

  const customPassport = makeFixture("Explicit description from passport", "fallback scope");
  assert.equal(
    projectSnapshot(customPassport).projects[0].description,
    "Explicit description from passport",
  );

  const bothEmpty = makeFixture("", "");
  assert.equal(projectSnapshot(bothEmpty).projects[0].description, "");
});

test("ProjectOverview hides About project when description is empty and shows it when non-empty", () => {
  const baseProject = {
    id: randomUUID(),
    name: "Demo",
    registered: true,
    available: true,
    entities: [],
    warnings: [],
  };
  const noop = async () => ({});
  const commonProps = {
    chats: [],
    terminals: [],
    workSummary: {},
    insightsState: { ready: true, items: [], route: "" },
    api: noop,
    post: noop,
    onEntity: () => {},
    onChat: () => {},
    onNewChat: () => {},
    onRefresh: () => {},
  };

  const emptyHtml = renderToStaticMarkup(
    React.createElement(ProjectOverview, {
      ...commonProps,
      project: { ...baseProject, description: "" },
    }),
  );
  assert.doesNotMatch(emptyHtml, /project-description/);
  assert.doesNotMatch(emptyHtml, /About project/);

  const whitespaceHtml = renderToStaticMarkup(
    React.createElement(ProjectOverview, {
      ...commonProps,
      project: { ...baseProject, description: "   " },
    }),
  );
  assert.doesNotMatch(whitespaceHtml, /project-description/);

  const filledHtml = renderToStaticMarkup(
    React.createElement(ProjectOverview, {
      ...commonProps,
      project: { ...baseProject, description: "Cohavero orchestration" },
    }),
  );
  assert.match(
    filledHtml,
    /<details class="project-description"><summary>About project<\/summary><p>Cohavero orchestration<\/p><\/details>/,
  );
});
