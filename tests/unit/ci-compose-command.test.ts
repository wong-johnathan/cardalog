import { expect, it } from "vitest";
import { spawnSync } from "node:child_process";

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
