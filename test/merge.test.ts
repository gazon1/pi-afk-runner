import { existsSync } from "node:fs";
import { mkdir, readdir, readFile, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";

import { describe, expect, it } from "vitest";

import { GATE_TIMEOUT_MS } from "../src/gates.js";
import {
  RECOUNT_LABEL,
  REVIEW_MARKER,
  mergePullRequestArgs,
  newestReviewVerdict,
  openPullRequestsArgs,
  type OpenPullRequest,
} from "../src/gh.js";
import { CommandFailed, runGit, type CommandRunner } from "../src/git.js";
import {
  issueNumberFromBranch,
  mergeReviewedPullRequests,
  type MergeOptions,
} from "../src/merge.js";
import { type AgentSession, type SessionFactory } from "../src/session.js";
import { VERDICT_TOOL_NAME } from "../src/decisions/index.js";
import { createFixtureRepository, gitOutput } from "./git-sandbox.js";

/** The stand-in for the repository's own setup script. */
const SETUP = "#!/usr/bin/env bash\nset -euo pipefail\n";

/** The reviewer: a session that ends on the verdict tool with `verdict`. */
function reviewer(tools: readonly unknown[] | undefined, verdict: "pass" | "fail") {
  return {
    async prompt() {
      const tool = tools?.[0] as {
        execute: (id: string, params: unknown) => Promise<unknown>;
      };
      await tool.execute("call-1", { verdict, findings: [] });
    },
    async abort() {},
    dispose() {},
  };
}

function isReviewer(tools: readonly unknown[] | undefined): boolean {
  return (tools ?? []).some(
    (tool) => (tool as { readonly name?: string }).name === VERDICT_TOOL_NAME,
  );
}

/**
 * A session factory whose reviewer passes, and whose merge agent resolves a
 * conflict by writing `shared.txt`.
 */
function resolvingSession(content = "resolved\n"): SessionFactory {
  return async ({ cwd, tools }): Promise<AgentSession> => {
    if (isReviewer(tools)) {
      return reviewer(tools, "pass");
    }
    return {
      async prompt() {
        await writeFile(join(cwd, "shared.txt"), content, "utf8");
      },
      async abort() {},
      dispose() {},
    };
  };
}

/** A candidate the collab pipeline considers landable. */
function reviewedPullRequest(overrides: Partial<OpenPullRequest> = {}): OpenPullRequest {
  return {
    number: 7,
    title: "an issue",
    headRefName: "agent/issue-42",
    isDraft: false,
    labels: [RECOUNT_LABEL],
    comments: [`${REVIEW_MARKER}\n\n**Verdict:** pass`],
    ...overrides,
  };
}

/** A `gh` that answers the pipeline's calls and remembers what was landed. */
function stubGh(pullRequests: readonly OpenPullRequest[]): {
  gh: (args: readonly string[]) => Promise<string>;
  calls: string[];
  merged: number[];
} {
  const calls: string[] = [];
  const merged: number[] = [];
  const gh = async (args: readonly string[]): Promise<string> => {
    calls.push(`gh ${args.join(" ")}`);
    if (args[0] === "pr" && args[1] === "list") {
      return JSON.stringify(pullRequests);
    }
    if (args[0] === "pr" && args[1] === "merge") {
      merged.push(Number(args[2]));
    }
    return "";
  };
  return { gh, calls, merged };
}

/** The repository's CI tool, answering green. */
const okRun: CommandRunner = async (spec) =>
  spec.command === "python3"
    ? JSON.stringify({ workflow: "ci.yml", verdict: "ci.yml  run 1  success", exit: 0 })
    : "";

/** A merge run over a fixture. */
function options(
  fixture: Awaited<ReturnType<typeof createFixtureRepository>>,
  gh: MergeOptions["gh"],
  overrides: Partial<MergeOptions> = {},
): MergeOptions {
  return {
    repo: "gazon1/sing",
    checkout: fixture.repo,
    remote: fixture.remote,
    baseBranch: "main",
    worktreeRoot: join(fixture.root, "worktrees"),
    git: (args, gitOptions) => runGit(args, gitOptions),
    gh,
    run: okRun,
    session: resolvingSession(),
    deadlineMs: 60_000,
    now: new Date("2026-11-02T09:00:00Z"),
    runId: "2026-11-02T09-00-00-000Z-abcdef12",
    ...overrides,
  };
}

/** Put a commit on `agent/issue-42` and push it, without touching the base. */
async function pushBranch(
  fixture: Awaited<ReturnType<typeof createFixtureRepository>>,
  file = "work.txt",
  content = "the work\n",
): Promise<string> {
  await gitOutput(["checkout", "-q", "-b", "agent/issue-42"], {
    cwd: fixture.repo,
    env: fixture.env,
  });
  const sha = await commitOn(fixture, file, content, "the work");
  await gitOutput(["push", "-q", fixture.remote, `${sha}:refs/heads/agent/issue-42`], {
    cwd: fixture.repo,
    env: fixture.env,
  });
  return sha;
}

/**
 * Push `agent/issue-42` with no history in common with the base.
 *
 * The merge of the base into such a branch is refused by git outright: it
 * fails, and it leaves no conflict behind.
 */
async function pushOrphanBranch(
  fixture: Awaited<ReturnType<typeof createFixtureRepository>>,
): Promise<string> {
  await gitOutput(["checkout", "-q", "--orphan", "agent/issue-42"], {
    cwd: fixture.repo,
    env: fixture.env,
  });
  await writeFile(join(fixture.repo, "work.txt"), "the work\n", "utf8");
  await gitOutput(["add", "-A"], { cwd: fixture.repo, env: fixture.env });
  await gitOutput(
    [
      "-c",
      "user.name=Fixture",
      "-c",
      "user.email=fixture@example.com",
      "commit",
      "-q",
      "-m",
      "the work",
    ],
    { cwd: fixture.repo, env: fixture.env },
  );
  const sha = await gitOutput(["rev-parse", "HEAD"], { cwd: fixture.repo, env: fixture.env });
  await gitOutput(["push", "-q", fixture.remote, `${sha}:refs/heads/agent/issue-42`], {
    cwd: fixture.repo,
    env: fixture.env,
  });
  await gitOutput(["checkout", "-q", "main"], { cwd: fixture.repo, env: fixture.env });
  return sha;
}

/** Move `main`: a commit on the checked-out branch, pushed. */
async function moveMain(
  fixture: Awaited<ReturnType<typeof createFixtureRepository>>,
  content: string,
): Promise<void> {
  await gitOutput(["checkout", "-q", "main"], { cwd: fixture.repo, env: fixture.env });
  const sha = await commitOn(fixture, "shared.txt", content, "the base moves");
  await gitOutput(["push", "-q", fixture.remote, `${sha}:refs/heads/main`], {
    cwd: fixture.repo,
    env: fixture.env,
  });
}

async function commitOn(
  fixture: Awaited<ReturnType<typeof createFixtureRepository>>,
  file: string,
  content: string,
  message: string,
): Promise<string> {
  await mkdir(dirname(join(fixture.repo, file)), { recursive: true });
  await writeFile(join(fixture.repo, file), content, "utf8");
  await gitOutput(["add", "-A"], { cwd: fixture.repo, env: fixture.env });
  await gitOutput(
    [
      "-c",
      "user.name=Fixture",
      "-c",
      "user.email=fixture@example.com",
      "commit",
      "-q",
      "-m",
      message,
    ],
    { cwd: fixture.repo, env: fixture.env },
  );
  return gitOutput(["rev-parse", "HEAD"], { cwd: fixture.repo, env: fixture.env });
}

describe("the review verdict the merge gate reads", () => {
  it("reads the newest marked comment and nothing else", () => {
    const pass = `${REVIEW_MARKER}\n\n**Verdict:** pass`;
    const fail = `${REVIEW_MARKER}\n\n**Verdict:** fail`;

    // The newest marked comment decides.
    expect(newestReviewVerdict([pass, fail])).toBe("fail");
    expect(newestReviewVerdict([fail, pass])).toBe("pass");

    // A comment that merely quotes the marker is not a review.
    expect(newestReviewVerdict(["the marker is <!-- agent-review -->"])).toBeNull();

    // A newest comment with no verdict decides nothing rather than falling
    // back to an older pass.
    expect(newestReviewVerdict([pass, `${REVIEW_MARKER}\n\nnotes only`])).toBeNull();

    // Two verdicts in one comment decide nothing.
    expect(
      newestReviewVerdict([`${REVIEW_MARKER}\n\n**Verdict:** pass\n**Verdict:** fail`]),
    ).toBeNull();

    // No review at all is not a pass.
    expect(newestReviewVerdict([])).toBeNull();
  });

  it("recognises the pipeline's own branches", () => {
    expect(issueNumberFromBranch("agent/issue-42")).toBe(42);
    expect(issueNumberFromBranch("agent/issue-7")).toBe(7);
    expect(issueNumberFromBranch("feature/thing")).toBeNull();
    expect(issueNumberFromBranch("agent/issue-42-extra")).toBeNull();
  });

  it("asks gh for the open pull requests against the base", () => {
    const args = openPullRequestsArgs("gazon1/sing", "main");
    expect(args).toContain("--base");
    expect(args[args.indexOf("--base") + 1]).toBe("main");
    expect(args).toContain("--state");
    expect(args).toContain("open");
    expect(args).toContain("--json");

    // The merge is the repository's shape: squash, and the branch goes.
    const merge = mergePullRequestArgs("gazon1/sing", 7);
    expect(merge).toContain("--squash");
    expect(merge).toContain("--delete-branch");
  });
});

describe("the merge pipeline", () => {
  it("test_only_a_reviewed_green_pull_request_is_merged", async () => {
    const fixture = await createFixtureRepository({
      files: { "scripts/setup-worktree.sh": SETUP },
    });
    try {
      await pushBranch(fixture);
      const { gh, merged, calls } = stubGh([reviewedPullRequest()]);

      const result = await mergeReviewedPullRequests(options(fixture, gh));

      expect(result.merged).toEqual([7]);
      expect(result.failed).toEqual([]);
      expect(merged).toEqual([7]);
      // The branch did not move, so it was landed as CI judged it.
      expect(calls.some((call) => call.includes("pr merge 7"))).toBe(true);
      expect(calls.some((call) => call.includes("pr comment"))).toBe(false);

      const record = await readFile(
        join(
          fixture.repo,
          "build",
          "diagnostics",
          "merge",
          "pr-7",
          "2026-11-02T09-00-00-000Z-abcdef12.md",
        ),
        "utf8",
      );
      expect(record).toContain("# Merge pull request 7");
      expect(record).toContain("pull request: 7");
      expect(record).toContain("merge — ok");
    } finally {
      await fixture.dispose();
    }
  });

  it("test_another_authors_pull_request_is_not_a_candidate", async () => {
    const fixture = await createFixtureRepository({
      files: { "scripts/setup-worktree.sh": SETUP },
    });
    try {
      await pushBranch(fixture);
      const { gh, merged, calls } = stubGh([
        reviewedPullRequest(),
        reviewedPullRequest({ number: 8, headRefName: "feature/thing" }),
      ]);

      const result = await mergeReviewedPullRequests(options(fixture, gh));

      // Only the work pipeline's own branch is a candidate: the pull request on
      // somebody else's branch is not even looked at.
      expect(result.merged).toEqual([7]);
      expect(merged).toEqual([7]);
      expect(calls.some((call) => call.includes("pr merge 8"))).toBe(false);
    } finally {
      await fixture.dispose();
    }
  });

  it("test_a_failed_or_missing_review_is_not_merged", async () => {
    const fixture = await createFixtureRepository({
      files: { "scripts/setup-worktree.sh": SETUP },
    });
    try {
      await pushBranch(fixture);
      const { gh, merged } = stubGh([
        reviewedPullRequest({ comments: [`${REVIEW_MARKER}\n\n**Verdict:** fail`] }),
      ]);

      const result = await mergeReviewedPullRequests(options(fixture, gh));

      expect(result.merged).toEqual([]);
      expect(merged).toEqual([]);
      expect(result.skipped[0]?.reason).toContain("fail");

      // And a pull request with no review is not a pass either.
      const none = stubGh([reviewedPullRequest({ comments: [] })]);
      const second = await mergeReviewedPullRequests(options(fixture, none.gh));
      expect(second.skipped[0]?.reason).toContain("no review verdict");
      expect(none.merged).toEqual([]);
    } finally {
      await fixture.dispose();
    }
  });

  it("test_a_red_ci_is_not_merged", async () => {
    const fixture = await createFixtureRepository({
      files: { "scripts/setup-worktree.sh": SETUP },
    });
    try {
      await pushBranch(fixture);
      const { gh, merged } = stubGh([reviewedPullRequest()]);
      const redRun: CommandRunner = async () =>
        JSON.stringify({
          workflow: "ci.yml",
          verdict: "ci.yml  run 1  failure",
          exit: 1,
        });

      const result = await mergeReviewedPullRequests(options(fixture, gh, { run: redRun }));

      expect(merged).toEqual([]);
      expect(result.skipped[0]?.reason).toContain("not green");
    } finally {
      await fixture.dispose();
    }
  });

  it("test_the_pull_request_is_read_again_before_it_is_merged", async () => {
    const fixture = await createFixtureRepository({
      files: { "scripts/setup-worktree.sh": SETUP },
    });
    try {
      await pushBranch(fixture);
      let lists = 0;
      const merged: number[] = [];
      const gh = async (args: readonly string[]): Promise<string> => {
        if (args[0] === "pr" && args[1] === "list") {
          lists += 1;
          // The first read is the selection; the second is the merge step's
          // re-check. A human posted `fail` in between.
          return JSON.stringify([
            lists === 1
              ? reviewedPullRequest()
              : reviewedPullRequest({
                  comments: [`${REVIEW_MARKER}\n\n**Verdict:** fail`],
                }),
          ]);
        }
        if (args[0] === "pr" && args[1] === "merge") {
          merged.push(Number(args[2]));
        }
        return "";
      };

      const result = await mergeReviewedPullRequests(options(fixture, gh));

      expect(merged).toEqual([]);
      expect(result.failed[0]?.step).toBe("merge");
      expect(result.failed[0]?.message).toContain("fail");
    } finally {
      await fixture.dispose();
    }
  });

  it("test_a_branch_that_moved_after_the_check_is_not_merged", async () => {
    const fixture = await createFixtureRepository({
      files: { "scripts/setup-worktree.sh": SETUP },
    });
    try {
      await pushBranch(fixture);
      let lists = 0;
      const merged: number[] = [];
      const gh = async (args: readonly string[]): Promise<string> => {
        if (args[0] === "pr" && args[1] === "list") {
          lists += 1;
          if (lists === 2) {
            // Someone pushes to the branch while this run was checking it.
            const sha = await commitOn(fixture, "later.txt", "moved\n", "the branch moves");
            await gitOutput(["push", "-q", fixture.remote, `${sha}:refs/heads/agent/issue-42`], {
              cwd: fixture.repo,
              env: fixture.env,
            });
          }
          return JSON.stringify([reviewedPullRequest()]);
        }
        if (args[0] === "pr" && args[1] === "merge") {
          merged.push(Number(args[2]));
        }
        return "";
      };

      const result = await mergeReviewedPullRequests(options(fixture, gh));

      expect(merged).toEqual([]);
      expect(result.failed[0]?.step).toBe("merge");
      expect(result.failed[0]?.message).toContain("branch moved");
    } finally {
      await fixture.dispose();
    }
  });

  it("test_a_fix_the_gate_forced_is_pushed_with_the_branch", async () => {
    const fixture = await createFixtureRepository({
      files: { "scripts/setup-worktree.sh": SETUP, "shared.txt": "the base\n" },
    });
    try {
      // The branch adds a file and the base changes another, so the merge is
      // clean but the branch moves — and the gate runs.
      await pushBranch(fixture, "work.txt", "the work\n");
      await moveMain(fixture, "the base moved\n");

      let gateCalls = 0;
      const gateTimeouts: (number | undefined)[] = [];
      const flakyGate: CommandRunner = async (spec) => {
        if (spec.command === "python3") {
          return JSON.stringify({
            workflow: "ci.yml",
            verdict: "ci.yml  run 1  success",
            exit: 0,
          });
        }
        if (spec.args[0] === "./check.sh") {
          gateCalls += 1;
          gateTimeouts.push(spec.timeoutMs);
          if (gateCalls === 1) {
            throw new Error("the gate is red");
          }
        }
        return "";
      };

      const { gh } = stubGh([reviewedPullRequest()]);
      const result = await mergeReviewedPullRequests(
        options(fixture, gh, {
          run: flakyGate,
          session: resolvingSession("both sides\n"),
        }),
      );

      expect(result.merged).toEqual([]);
      expect(gateCalls).toBe(2);
      // The gate takes its own hour or what the run has left, whichever is
      // smaller: at this run's ceiling that is the share, not the hour. Without
      // the clip a merge could sit in `./check.sh` past the sweep's clock.
      expect(gateTimeouts).toHaveLength(2);
      expect(gateTimeouts[0]).toBeGreaterThan(0);
      expect(gateTimeouts[0]).toBeLessThan(GATE_TIMEOUT_MS);

      // The fix was committed after merge-sync recorded the head, and it is on
      // the branch that was pushed — not dropped with the worktree.
      const pushed = await gitOutput(["rev-parse", "agent/issue-42"], {
        cwd: fixture.remote,
        env: fixture.env,
      });
      expect(
        await gitOutput(["show", `${pushed}:shared.txt`], {
          cwd: fixture.remote,
          env: fixture.env,
        }),
      ).toBe("both sides");
    } finally {
      await fixture.dispose();
    }
  });

  it("test_the_merge_runs_gate_log_lands_in_the_merge_runs_own_directory", async () => {
    // A merge run has its own diagnostics: the work run's directory holds the
    // work run's files, and a merge that put its gate's log there would write
    // into a directory that is not its own.
    const fixture = await createFixtureRepository({
      files: { "scripts/setup-worktree.sh": SETUP, "shared.txt": "the base\n" },
    });
    try {
      // The branch adds a file and the base changes another, so the merge is
      // clean but the branch moves — and the gate runs.
      await pushBranch(fixture, "work.txt", "the work\n");
      await moveMain(fixture, "the base moved\n");

      const failingGate: CommandRunner = async (spec) => {
        if (spec.command === "python3") {
          return JSON.stringify({
            workflow: "ci.yml",
            verdict: "ci.yml  run 1  success",
            exit: 0,
          });
        }
        if (spec.args[0] === "./check.sh") {
          // The gate says what it has to say, and it says it in the file the
          // merge's record is about to name.
          if (spec.outputFile !== undefined) {
            await writeFile(spec.outputFile, "the gate is red\n", "utf8");
          }
          throw new CommandFailed(1, spec.command, [...spec.args], "the gate is red", "");
        }
        return "";
      };

      const { gh } = stubGh([reviewedPullRequest()]);
      const result = await mergeReviewedPullRequests(
        options(fixture, gh, { run: failingGate }),
      );

      // The gate refused the branch, and the merge stopped at it.
      expect(result.failed[0]?.step).toBe("gates");

      // The log is in the merge run's own directory, under the run's own name.
      const directory = join(fixture.repo, "build", "diagnostics", "merge", "pr-7");
      const log = join(directory, "2026-11-02T09-00-00-000Z-abcdef12-gates.log");
      expect(existsSync(log)).toBe(true);

      // And it is the only gates log there is: the work run's directory is not
      // the merge's to write in.
      const logs = (
        await readdir(join(fixture.repo, "build", "diagnostics"), { recursive: true })
      ).filter((name) => name.endsWith("-gates.log"));
      expect(logs).toEqual([
        join("merge", "pr-7", "2026-11-02T09-00-00-000Z-abcdef12-gates.log"),
      ]);

      // The record names it, and the file it names is the one that is there.
      const record = await readFile(
        join(directory, "2026-11-02T09-00-00-000Z-abcdef12.md"),
        "utf8",
      );
      const named = /the whole output is at (.+?)(?: — |$)/m.exec(record)?.[1];
      expect(named).toBe(log);
    } finally {
      await fixture.dispose();
    }
  });

  it("test_a_merge_that_fails_without_a_conflict_does_not_start_the_agent", async () => {
    const fixture = await createFixtureRepository({
      files: { "scripts/setup-worktree.sh": SETUP },
    });
    try {
      // The branch has no history in common with the base: `git merge` refuses
      // it outright, and there is no conflict to resolve.
      await pushOrphanBranch(fixture);

      const sessions: string[] = [];
      const countingSession: SessionFactory = async ({ tools }) => {
        sessions.push(isReviewer(tools) ? "review" : "agent");
        return {
          async prompt() {},
          async abort() {},
          dispose() {},
        };
      };

      const { gh, merged } = stubGh([reviewedPullRequest()]);
      const result = await mergeReviewedPullRequests(
        options(fixture, gh, { session: countingSession }),
      );

      // The merge failed and the step failed with git's own reason.
      expect(result.failed[0]?.step).toBe("merge-sync");
      expect(result.failed[0]?.message).toContain("unrelated histories");

      // And the record says why the merge failed, at the step that failed.
      const record = await readFile(
        join(
          fixture.repo,
          "build",
          "diagnostics",
          "merge",
          "pr-7",
          "2026-11-02T09-00-00-000Z-abcdef12.md",
        ),
        "utf8",
      );
      expect(record).toContain("merge-sync");
      expect(record).toContain("unrelated histories");

      // And no agent was started: there was no conflict to resolve.
      expect(sessions).toEqual([]);
      expect(merged).toEqual([]);
      expect(result.merged).toEqual([]);
    } finally {
      await fixture.dispose();
    }
  });

  it("test_a_conflict_is_resolved_pushed_and_reviewed_but_lands_on_a_later_run", async () => {
    const fixture = await createFixtureRepository({
      files: { "scripts/setup-worktree.sh": SETUP, "shared.txt": "the base\n" },
    });
    try {
      // The branch and the base both change the same file.
      await pushBranch(fixture, "shared.txt", "the branch\n");
      const branchSha = await gitOutput(["rev-parse", "agent/issue-42"], {
        cwd: fixture.remote,
        env: fixture.env,
      });
      await moveMain(fixture, "the base moved\n");

      const { gh, merged, calls } = stubGh([reviewedPullRequest()]);
      const result = await mergeReviewedPullRequests(
        options(fixture, gh, { session: resolvingSession("both sides\n") }),
      );

      // Nothing is landed this run: the new commit's CI has not judged it.
      expect(merged).toEqual([]);
      expect(result.merged).toEqual([]);
      expect(result.failed).toEqual([]);
      expect(result.skipped[0]?.reason).toContain("lands once CI is green");

      // The resolution was pushed, and a fresh review was posted for the new diff.
      const pushed = await gitOutput(["rev-parse", "agent/issue-42"], {
        cwd: fixture.remote,
        env: fixture.env,
      });
      expect(pushed).not.toBe(branchSha);
      expect(calls.some((call) => call.includes("pr comment"))).toBe(true);

      // And the next run, with CI green, lands it.
      const next = stubGh([reviewedPullRequest()]);
      const landed = await mergeReviewedPullRequests(options(fixture, next.gh));
      expect(landed.merged).toEqual([7]);
      expect(next.merged).toEqual([7]);
    } finally {
      await fixture.dispose();
    }
  });

  it("test_the_merge_writes_a_journal_beside_its_record", async () => {
    // The record of a merge is written when the merge ends — and a merge that
    // is killed writes no record at all. The journal is the file beside it: it
    // is there before the session works, and it grows while the merge works.
    const fixture = await createFixtureRepository({
      files: { "scripts/setup-worktree.sh": SETUP, "shared.txt": "the base\n" },
    });
    try {
      // The branch and the base both change the same file, so the merge has
      // to resolve a conflict — and the resolution is a session.
      await pushBranch(fixture, "shared.txt", "the branch\n");
      await moveMain(fixture, "the base moved\n");

      const { gh } = stubGh([reviewedPullRequest()]);
      const session: SessionFactory = async (sessionOptions) => {
        sessionOptions.onEvent?.("the merge agent is working");
        return resolvingSession("both sides\n")(sessionOptions);
      };

      await mergeReviewedPullRequests(options(fixture, gh, { session }));

      // The journal sits beside the record, under the same directory shape.
      const journal = join(
        fixture.repo,
        "build",
        "diagnostics",
        "merge",
        "pr-7",
        "2026-11-02T09-00-00-000Z-abcdef12.log",
      );
      expect(existsSync(journal)).toBe(true);
      expect(await readFile(journal, "utf8")).toContain("the merge agent is working");
    } finally {
      await fixture.dispose();
    }
  });

  it("test_the_sweep_writes_a_journal_beside_the_pull_request_journals", async () => {
    // Each pull request the sweep starts has a journal of its own. The sweep has
    // one too: a sweep killed between two pull requests leaves only those
    // behind, and nothing says what the sweep was doing.
    const fixture = await createFixtureRepository({
      files: { "scripts/setup-worktree.sh": SETUP },
    });
    try {
      const { gh } = stubGh([
        reviewedPullRequest({ number: 7, isDraft: true }),
        reviewedPullRequest({ number: 8, comments: [`${REVIEW_MARKER}\n\n**Verdict:** fail`] }),
        reviewedPullRequest({ number: 9, headRefName: "someone/feature" }),
      ]);

      await mergeReviewedPullRequests(options(fixture, gh));

      // The file sits under `build/diagnostics/merge/`, beside the per-pull-request
      // directories, and it is one file per run.
      const journal = join(
        fixture.repo,
        "build",
        "diagnostics",
        "merge",
        "2026-11-02T09-00-00-000Z-abcdef12.log",
      );
      expect(existsSync(journal)).toBe(true);
      const lines = await readFile(journal, "utf8");
      expect(lines).toContain("left #7 alone — it is a draft");
      expect(lines).toContain("left #8 alone — its newest review said fail");
      expect(lines).toContain("left #9 alone — its branch is not ours");
      // The summary counts the pull requests the sweep left alone — the one
      // whose branch is not ours is one of them, and the result does not name
      // it.
      expect(lines).toContain("the sweep ended — 0 landed, 3 left alone, 0 stopped");
    } finally {
      await fixture.dispose();
    }
  });

  it("test_a_sweep_that_dies_before_it_reads_the_candidates_leaves_its_journal", async () => {
    const fixture = await createFixtureRepository({
      files: { "scripts/setup-worktree.sh": SETUP },
    });
    try {
      const gh = async (): Promise<string> => {
        throw new Error("gh is down");
      };

      await expect(mergeReviewedPullRequests(options(fixture, gh))).rejects.toThrow("gh is down");

      // The journal is there before the candidates are read, so a sweep that
      // dies leaves the file behind.
      const journal = join(
        fixture.repo,
        "build",
        "diagnostics",
        "merge",
        "2026-11-02T09-00-00-000Z-abcdef12.log",
      );
      expect(existsSync(journal)).toBe(true);
    } finally {
      await fixture.dispose();
    }
  });

  it("test_the_record_says_the_deadline_cut_the_merge_session", async () => {
    const fixture = await createFixtureRepository({
      files: { "scripts/setup-worktree.sh": SETUP, "shared.txt": "the base\n" },
    });
    try {
      // A conflict, and a merge agent whose turn never settles: the deadline is
      // what ends it. The record has to say so, or it is the same record a
      // human's stop would leave.
      await pushBranch(fixture, "shared.txt", "the branch\n");
      await moveMain(fixture, "the base moved\n");

      const wedged: SessionFactory = async ({ tools }) =>
        isReviewer(tools)
          ? reviewer(tools, "pass")
          : {
              async prompt() {
                await new Promise<void>(() => {
                  // never settles on its own
                });
              },
              async abort() {},
              dispose() {},
            };

      const { gh } = stubGh([reviewedPullRequest()]);
      const result = await mergeReviewedPullRequests(
        options(fixture, gh, { session: wedged, deadlineMs: 2000 }),
      );

      expect(result.merged).toEqual([]);
      // The resolution is one turn, so the message does not count turns.
      expect(result.failed[0]?.message).toContain("the merge session hit its");
      expect(result.failed[0]?.message).not.toContain("of 1 turn");

      const record = await readFile(
        join(
          fixture.repo,
          "build",
          "diagnostics",
          "merge",
          "pr-7",
          "2026-11-02T09-00-00-000Z-abcdef12.md",
        ),
        "utf8",
      );
      expect(record).toContain("merge-sync — failed");
      expect(record).toContain("the merge session hit its");
      expect(record).toContain("deadline");
    } finally {
      await fixture.dispose();
    }
  });

  it("test_a_spent_budget_starts_no_pull_request", async () => {
    const fixture = await createFixtureRepository({
      files: { "scripts/setup-worktree.sh": SETUP },
    });
    try {
      const { gh } = stubGh([reviewedPullRequest()]);
      const started: string[] = [];
      const counting: SessionFactory = async ({ tools }) => {
        started.push(isReviewer(tools) ? "review" : "agent");
        return {
          async prompt() {},
          async abort() {},
          dispose() {},
        };
      };
      const reads: string[] = [];
      const countingRun: CommandRunner = async (spec) => {
        reads.push(spec.command);
        return "";
      };

      const result = await mergeReviewedPullRequests(
        options(fixture, gh, { session: counting, run: countingRun, deadlineMs: 0 }),
      );

      // The clock was gone before the first candidate: it is left whole, and
      // the reason names the run's clock rather than the pull request.
      expect(started).toEqual([]);
      // And nothing was asked about it: a spent clock does not spend a `gh`
      // call either.
      expect(reads).toEqual([]);
      expect(result.merged).toEqual([]);
      expect(result.failed).toEqual([]);
      expect(result.skipped[0]?.reason).toBe("the run's deadline left no budget");
    } finally {
      await fixture.dispose();
    }
  });

  it("test_a_cut_off_review_does_not_merge_and_leaves_the_pull_request_open", async () => {
    const fixture = await createFixtureRepository({
      files: { "scripts/setup-worktree.sh": SETUP, "shared.txt": "the base\n" },
    });
    try {
      await pushBranch(fixture, "shared.txt", "the branch\n");
      await moveMain(fixture, "the base moved\n");

      const session: SessionFactory = async ({ cwd, tools }) => {
        if (isReviewer(tools)) {
          return {
            async prompt() {
              await new Promise<void>(() => {});
            },
            async abort() {},
            dispose() {},
          };
        }
        return {
          async prompt() {
            await writeFile(join(cwd, "shared.txt"), "resolved\n", "utf8");
          },
          async abort() {},
          dispose() {},
        };
      };

      const { gh, merged, calls } = stubGh([reviewedPullRequest()]);
      const result = await mergeReviewedPullRequests(
        options(fixture, gh, { session, deadlineMs: 2000 }),
      );

      expect(result.merged).toEqual([]);
      expect(merged).toEqual([]);
      expect(result.failed[0]?.step).toBe("merge-review");
      expect(result.failed[0]?.message).toContain("hit its");

      // not merged
      expect(calls.some((call) => call.includes("merge"))).toBe(false);
    } finally {
      await fixture.dispose();
    }
  });

  it("test_a_stopped_merge_ends_at_the_next_step_and_lands_nothing", async () => {
    const fixture = await createFixtureRepository({
      files: { "scripts/setup-worktree.sh": SETUP },
    });
    try {
      await pushBranch(fixture);
      const { gh, merged } = stubGh([reviewedPullRequest()]);
      // The flag is asked once before the candidate and once before every
      // step, so the third ask is the one that finds the stop: the worktree
      // step ran, and the step after it does not.
      let asks = 0;
      const stopped = (): boolean => {
        asks += 1;
        return asks >= 3;
      };

      const result = await mergeReviewedPullRequests(options(fixture, gh, { stopped }));

      // The pull request stays open and unlanded.
      expect(result.merged).toEqual([]);
      expect(merged).toEqual([]);
      // The failure names the step the merge stopped at.
      expect(result.failed[0]?.step).toBe("merge-sync");
      expect(result.failed[0]?.message).toContain("stopped");

      const record = await readFile(
        join(
          fixture.repo,
          "build",
          "diagnostics",
          "merge",
          "pr-7",
          "2026-11-02T09-00-00-000Z-abcdef12.md",
        ),
        "utf8",
      );
      expect(record).toContain("merge-sync — stopped");
    } finally {
      await fixture.dispose();
    }
  });
});
