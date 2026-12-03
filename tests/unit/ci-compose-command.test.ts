import { expect, it } from "vitest";
import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { parse } from "yaml";

it("renders with docker compose on hosted runners, retaining standalone local/explicit support", () => {
  const moduleUrl = new URL("../../scripts/poc/compose-command.mjs", import.meta.url).href;
  const result = spawnSync(process.execPath, ["--input-type=module", "-e", `
    import {composeInvocation} from ${JSON.stringify(moduleUrl)};
    console.log(JSON.stringify([
      composeInvocation(undefined,false), composeInvocation(undefined,true),
      composeInvocation('docker',true), composeInvocation('/approved/docker-compose',false)
    ]));
  `], { encoding: "utf8" });
  expect(result.status, result.stderr).toBe(0);
  expect(JSON.parse(result.stdout)).toEqual([
    { binary: "docker", prefix: ["compose"] },
    { binary: "/opt/data/home/.local/bin/docker-compose", prefix: [] },
    { binary: "docker", prefix: ["compose"] },
    { binary: "/approved/docker-compose", prefix: [] },
  ]);
});

it("requires explicit selection of pull-only deployment or the exact source-build override", () => {
  const moduleUrl = new URL("../../scripts/poc/compose-command.mjs", import.meta.url).href;
  const result = spawnSync(process.execPath, ["--input-type=module", "-e", `
    import {composeFileArgs} from ${JSON.stringify(moduleUrl)};
    const modes = [composeFileArgs('pull'), composeFileArgs('build'), composeFileArgs('build', file => '/checkout/'+file)];
    try {composeFileArgs(); process.exitCode=1;}catch(error){modes.push(error.message)}
    console.log(JSON.stringify(modes));
  `], { encoding: "utf8" });
  expect(result.status, result.stderr).toBe(0);
  expect(JSON.parse(result.stdout)).toEqual([
    ["-f", "docker-compose.yml"],
    ["-f", "docker-compose.yml", "-f", "docker-compose.build.yml"],
    ["-f", "/checkout/docker-compose.yml", "-f", "/checkout/docker-compose.build.yml"],
    "COMPOSE_MODE_REQUIRED",
  ]);
});

it("keeps the hosted smoke and its cleanup tied to the explicit build mode", () => {
  const smoke = readFileSync("scripts/poc/smoke.mjs", "utf8");
  expect(smoke).toContain("const buildFiles=composeFileArgs('build')");
  expect(smoke).toContain("const args=[...prefix,...buildFiles,'--project-name',project]");
  expect(smoke).toContain("compose('up','--build','-d','--wait'");
  const workflow = parse(readFileSync(".github/workflows/poc-compose.yml", "utf8"));
  expect(workflow.jobs.smoke.steps).toEqual(expect.arrayContaining([
    expect.objectContaining({ run: "node scripts/poc/smoke.mjs" }),
    expect.objectContaining({ if: "always()", run: 'docker compose -f docker-compose.yml -f docker-compose.build.yml --project-name "$COMPOSE_PROJECT_NAME" down --volumes --remove-orphans --timeout 20' }),
  ]));
});
