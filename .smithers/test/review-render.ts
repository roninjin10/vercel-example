// Run in a worker so the browser globals and dependency doubles cannot leak
// into other Bun tests. The real review app selects the run, reads rows,
// computes the verdict and builds the issue list.
import { mock } from "bun:test";
import { parentPort, workerData } from "node:worker_threads";

export type Snapshot = {
  status?: string | null;
  recentStatus?: string;
  outputs: Record<string, unknown>;
  filter?: "critical" | "major" | "minor" | "nit";
  // Optional gateway update between a filter click and the next render.
  nextOutputs?: Record<string, unknown>;
};
export type View = Partial<Record<string, string[]>>;

let snapshot: Snapshot;
let app: () => Child;
let state: unknown[];
let cursor: number;

mock.module("react", () => ({
  useMemo: (compute: () => unknown) => compute(),
  useState(initial: unknown) {
    const slot = cursor++;
    if (slot === state.length) state.push(initial);
    return [
      state[slot],
      (value: unknown) => {
        state[slot] = value;
      },
    ];
  },
}));

// Preserve the child tree so only elements returned by the app are observed.
type Child = string | number | boolean | null | undefined | Props | Child[];
type Props = {
  children?: Child;
  "data-testid"?: string;
  onClick?: () => void;
};
function element(type: unknown, props: Props) {
  return typeof type === "function" ? () => type(props) : props;
}

for (const runtime of ["react/jsx-runtime", "react/jsx-dev-runtime"]) {
  mock.module(runtime, () => ({
    jsx: element,
    jsxs: element,
    jsxDEV: element,
    Fragment: Symbol(),
  }));
}
mock.module("smithers-orchestrator/gateway-react", () => ({
  createGatewayReactRoot(root: () => Child) {
    app = root;
  },
  useGatewayActions: () => ({}),
  useGatewayRunEvents: () => ({ events: [] }),
  useGatewayRuns: () => ({
    data: [
      { runId: "r", workflowKey: "review", status: snapshot.recentStatus },
    ],
  }),
  useGatewayRun: (id: string) => ({
    data: id === "r" ? { runId: id, status: snapshot.status } : undefined,
  }),
  useGatewayNodeOutput: ({
    runId,
    nodeId,
    iteration,
  }: {
    runId: string;
    nodeId: string;
    iteration: number;
  }) => ({
    data:
      runId === "r" && iteration === 0 ? snapshot.outputs[nodeId] : undefined,
  }),
}));

Object.defineProperty(globalThis, "document", { value: {} });
await import("../ui/review.tsx");

function render() {
  const view: View = {};
  const clicks: Record<string, () => void> = {};
  function visit(child: Child): string {
    if (child == null || typeof child === "boolean") return "";
    if (Array.isArray(child)) return child.map(visit).join(" ");
    if (typeof child !== "object") return String(child);
    const text = visit(child.children);
    const id = child["data-testid"];
    if (id && id !== "review-ui") {
      (view[id] ??= []).push(text.replace(/\s+/g, " ").trim());
      if (child.onClick) clicks[id] = child.onClick;
    }
    return text;
  }
  cursor = 0;
  visit(app());
  return { view, clicks };
}

parentPort!.postMessage(
  (workerData as Snapshot[]).map((input) => {
    snapshot = input;
    state = [];
    const first = render();
    if (!input.filter) return first.view;
    first.clicks["review-filter-" + input.filter]();
    if (input.nextOutputs) snapshot = { ...input, outputs: input.nextOutputs };
    return render().view;
  }),
);
