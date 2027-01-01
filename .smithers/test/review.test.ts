import { expect, test } from "bun:test";
import { once } from "node:events";
import { Worker } from "node:worker_threads";
import type { Snapshot, View } from "./review-render";

async function render(inputs: Snapshot[]): Promise<View[]> {
  const worker = new Worker(new URL("./review-render.ts", import.meta.url), {
    workerData: inputs,
  });
  try {
    const [views] = await once(worker, "message");
    expect(views).toHaveLength(inputs.length);
    return views;
  } finally {
    await worker.terminate();
  }
}

// Cartesian product of six independent lanes. A hole is distinct from a denial.
type Vote = boolean | null;
let panels: Vote[][] = [[]];
for (let lane = 0; lane < 6; lane++) {
  panels = panels.flatMap((panel) =>
    [null, false, true].map((vote) => [...panel, vote]),
  );
}

// The moderator alone decides. Panelist votes affect the tally, never the
// headline or whether an empty issue list represents a clean review.
const decisions = [
  ["waiting-event", null, "pending"],
  ["continued", null, "missing"],
  ["waiting-event", false, "blocked"],
  ["continued", false, "blocked"],
  ["waiting-event", true, "approved"],
  ["continued", true, "approved"],
] as const;

const messages = {
  pending: ["Awaiting synthesized verdict", "awaiting the synthesized verdict"],
  missing: ["No synthesized verdict", "no synthesized verdict"],
  blocked: ["Blocked — synthesized verdict", "see the verdict feedback"],
  approved: ["Approved — synthesized verdict", "No issues raised"],
};

for (const [status, moderator, decision] of decisions) {
  test(`${status} with moderator ${moderator} across all 729 panels`, async () => {
    const [headline, empty] = messages[decision];
    const inputs = panels.map((panel) => {
      const outputs: Snapshot["outputs"] = {};
      panel.forEach((approved, lane) => {
        if (approved !== null) {
          outputs[`review-panelist-${lane}`] = {
            approved,
            reviewer: `P${lane}`,
          };
        }
      });
      if (moderator !== null) {
        outputs["review-moderator"] = { row: { approved: moderator } };
      }
      return { status, outputs };
    });
    const views = await render(inputs);
    expect(views).toHaveLength(729);
    views.forEach((view, index) => {
      const panel = panels[index];
      const votes = panel.filter((vote) => vote !== null);
      const yes = votes.filter(Boolean).length;
      const context = JSON.stringify(panel);
      // A sparse panel must preserve the original lane identity as well as
      // the aggregate tally. Swapping two reviewers would preserve the tally.
      const lanes = panel.map((_, i) => view[`review-reviewer-${i}`]?.[0]);
      const expected = panel.map((vote, i) =>
        vote === null
          ? undefined
          : expect.stringContaining(`P${i} ${vote ? "approved" : "denied"}`),
      );
      expect(lanes, context).toEqual(expected);

      if (votes.length === 0 && decision === "pending") {
        expect(view["review-empty"]?.[0], context).toContain(
          "Waiting for the review panel",
        );
        expect(view["review-verdict"], context).toBeUndefined();
        return;
      }
      const card = view["review-verdict"]?.[0];
      expect(card, context).toContain(headline);
      expect(card, context).toContain(
        `${yes} of ${votes.length} panelists approved`,
      );
      const message =
        votes.length === 0 && decision === "missing"
          ? "No review output"
          : empty;
      const copy = view["review-issues-empty"]?.[0];
      expect(copy, context).toContain(message);
      expect(copy?.includes("nothing to flag"), context).toBe(
        moderator === true,
      );
    });
  });
}

test("run detail overrides a stale recent status for cancellation and missing verdicts", async () => {
  const active = [
    undefined,
    null,
    "running",
    "waiting",
    "waiting-approval",
    "waiting-timer",
    "waiting-future",
  ];
  const terminal = ["finished", "failed", "cancelled", "continued"];
  const views = await render([
    ...active.map((status) => ({
      status,
      recentStatus: "finished",
      outputs: {},
    })),
    ...terminal.map((status) => ({
      status,
      recentStatus: "running",
      outputs: {},
    })),
  ]);
  for (const view of views.slice(0, active.length)) {
    expect(view["review-cancel"]).toEqual(["Cancel"]);
    expect(view["review-empty"]?.[0]).toContain("Waiting for the review panel");
    expect(view["review-verdict"]).toBeUndefined();
  }
  for (const view of views.slice(active.length)) {
    expect(view["review-cancel"]).toBeUndefined();
    expect(view["review-verdict"]?.[0]).toContain("No synthesized verdict");
    expect(view["review-issues-empty"]).toEqual([
      "No review output was produced.",
    ]);
  }
});

test("severity clicks follow panel issues until synthesis replaces the entire list", async () => {
  const panel = {
    "review-panelist-0": {
      row: {
        reviewer: "Ada",
        approved: false,
        issues: [{ severity: "critical", title: "Old finding" }],
      },
    },
    "review-panelist-5": {
      reviewer: "Sam",
      approved: true,
      issues: [{ severity: "nit", title: "Spelling" }],
    },
  };
  const outputs = {
    ...panel,
    "review-moderator": {
      approved: false,
      feedback: "One fix",
      issues: [{ severity: "major", title: "Merged finding", file: "a.ts" }],
    },
  };
  const [all, nit, hidden, major, cleared] = await render([
    { status: "running", outputs: panel },
    { status: "running", outputs: panel, filter: "nit" },
    {
      status: "running",
      outputs: panel,
      filter: "critical",
      nextOutputs: outputs,
    },
    { status: "finished", outputs, filter: "major" },
    {
      status: "running",
      outputs: panel,
      filter: "nit",
      nextOutputs: {
        ...panel,
        "review-moderator": { row: { approved: true, issues: [] } },
      },
    },
  ]);
  expect(all["review-issue"]).toEqual([
    "critical Old finding flagged by Ada",
    "nit Spelling flagged by Sam",
  ]);
  expect(nit["review-issue"]).toEqual(["nit Spelling flagged by Sam"]);
  expect(hidden["review-filter-all"]).toEqual(["all 1"]);
  expect(hidden["review-filter-critical"]).toEqual(["critical 0"]);
  expect(hidden["review-issue"]).toBeUndefined();
  expect(hidden["review-issues-empty"]).toEqual(["No critical issues."]);
  expect(major["review-synthesis-feedback"]).toEqual(["One fix"]);
  expect(major["review-issue"]).toEqual([
    "major Merged finding a.ts flagged by synthesized",
  ]);
  expect(cleared["review-filter-all"]).toEqual(["all 0"]);
  expect(cleared["review-issue"]).toBeUndefined();
  expect(cleared["review-issues-empty"]?.[0]).toContain("nothing to flag");
  expect(cleared["review-reviewer-0"]?.[0]).toContain("critical 1");
});

test("invalid moderator rows cannot turn a panelist approval into a verdict", async () => {
  const malformed = [
    { approved: "true" },
    { row: { approved: 1 } },
    { approved: true, row: {} },
    [{ approved: true }],
  ];
  const views = await render(
    malformed.map((moderator) => ({
      status: "finished",
      outputs: {
        "review-panelist-1": { row: { approved: true } },
        "review-panelist-2": { row: { issues: [] } },
        "review-moderator": moderator,
      },
    })),
  );
  for (const view of views) {
    const card = view["review-verdict"]?.[0];
    expect(card).toContain("1 of 1 panelists approved");
    expect(card).toContain("No synthesized verdict");
    expect(view["review-reviewer-1"]?.[0]).toContain("reviewer-2 approved");
    expect(view["review-issues-empty"]?.[0]).toContain(
      "no synthesized verdict",
    );
  }
});
