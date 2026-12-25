import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import test from "node:test";

const read = (name) => readFileSync(".github/workflows/" + name, "utf8");
const manualGuard = (target) => "github.event_name == 'workflow_dispatch' && github.ref == 'refs/heads/main' && github.repository == 'cvsz/z-platform' && inputs.target == '" + target + "'";
const privilegedJob = (text, name) => text.split("\n  " + name + ":\n")[1];

test("normal pushes and PRs cannot publish images; manual target and exact SHA admission required", () => {
  const workflow = read("container-images.yml");
  assert.match(workflow, /^  pull_request:/m);
  assert.match(workflow, /^  push:/m);
  assert.match(workflow, /default: validate/);
  assert.ok(workflow.includes(manualGuard("publish-images")));
  const job = privilegedJob(workflow, "publish");
  assert.ok(job.includes(manualGuard("publish-images")));
  assert.match(job, /needs: admission/);
  assert.match(job, /actions: read/);
  assert.match(privilegedJob(workflow, "admission"), /actions: read/);
  assert.match(job, /verify-container-image-admission\.mjs/);
  assert.doesNotMatch(workflow, /type=raw,value=latest/);
  assert.doesNotMatch(workflow.split("\njobs:")[0], /packages: write|id-token: write/);
});

test("website validation runs on PR/main but production D1/deploy is manual and admitted", () => {
  const workflow = read("deploy-zeaz-web.yml");
  assert.match(workflow, /^  pull_request:/m);
  assert.match(workflow, /^  push:/m);
  assert.match(workflow, /default: validate/);
  assert.doesNotMatch(workflow, /pnpm --dir apps\/zeaz-web/);
  for (const task of ["build", "lint", "test"]) assert.ok(workflow.includes("npm --prefix apps/zeaz-web run " + task));
  assert.ok(workflow.includes(manualGuard("deploy-production")));
  const job = privilegedJob(workflow, "deploy");
  assert.ok(job.includes(manualGuard("deploy-production")));
  assert.match(job, /needs: admission/);
  assert.match(job, /environment: production/);
  assert.match(job, /actions: read/);
  assert.match(privilegedJob(workflow, "admission"), /actions: read/);
  assert.match(job, /verify-container-image-admission\.mjs/);
  assert.ok(job.indexOf("verify-container-image-admission.mjs") < job.indexOf("d1 migrations apply"));
  assert.doesNotMatch(workflow.split("\n  deploy:")[0], /secrets\.CLOUDFLARE_API_TOKEN|wrangler.*deploy|d1 migrations apply/);
});

test("PR audit cannot access reviewer credential or execute PR repository scripts", () => {
  const workflow = read("automated-audit-review-approve.yml");
  assert.doesNotMatch(workflow, /secrets\.|(?:pull-requests|issues|contents): write|gh pr review|post-review-comment\.sh|python3 scripts\//);
  assert.match(workflow, /persist-credentials: false/);
  assert.match(workflow, /git rev-parse HEAD/);
  assert.equal(existsSync(".github/scripts/post-review-comment.sh"), false);
  assert.match(workflow, /select\(\.state == "open"\) \| \.head\.sha/);
});

test("open PR hygiene does not require signing or external-review credentials", () => {
  const workflow = read("auto-fix-open-prs.yml");
  assert.doesNotMatch(workflow, /secrets\.|(?:pull-requests|issues|contents): write|actions\/checkout/);
  assert.match(workflow, /pulls\?state=open/);
});

for (const filename of ["apikey-tools.yml", "validate-release-evidence.yml"]) {
  test(filename + " executes PR validation only on hosted capacity", () => {
    const workflow = read(filename);
    assert.match(workflow, /runs-on: ubuntu-latest/);
    assert.doesNotMatch(workflow, /runs-on: self-hosted/);
    assert.match(workflow, /persist-credentials: false/);
  });
}
