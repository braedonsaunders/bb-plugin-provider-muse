import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, afterEach, beforeEach, expect, it } from "vitest";
import {
  experimental_captureBridgeJsonRpcOutput as captureBridgeJsonRpcOutput,
  type CapturedBridgeJsonRpcOutput,
} from "@get-bb/plugin-sdk/provider-bridge/testing";

const fixtureDir = dirname(fileURLToPath(import.meta.url));

const previousExecutable = process.env.BB_MUSE_EXECUTABLE;
const previousApiKey = process.env.META_API_KEY;
const previousForkLog = process.env.FAKE_MUSE_FORK_LOG;
const previousTurnsFile = process.env.FAKE_MUSE_TURNS_FILE;

let output: CapturedBridgeJsonRpcOutput;
let received: Record<string, unknown>[] = [];
let workspaceDir: string;
let forkLogPath: string;
let turnsFilePath: string;
let nextId = 1;

process.env.BB_MUSE_EXECUTABLE = join(fixtureDir, "fake-muse-serve.mjs");
process.env.META_API_KEY = "fork-checkpoint-test-key";

const { handleLine } = await import("../src/provider-bridge.js");

function sendRequest(method: string, params: Record<string, unknown>): number {
  const id = nextId++;
  handleLine(JSON.stringify({ jsonrpc: "2.0", id, method, params }));
  return id;
}

async function waitFor<T>(
  predicate: (messages: Record<string, unknown>[]) => T | undefined,
  timeoutMs = 10_000,
): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    for (const raw of output.takeMessages()) {
      received.push(raw as unknown as Record<string, unknown>);
    }
    const found = predicate(received);
    if (found !== undefined) {
      return found;
    }
    await new Promise((resolve) => setTimeout(resolve, 15));
  }
  throw new Error(
    `Timed out waiting for bridge message; saw ${JSON.stringify(received)}`,
  );
}

async function waitForResponse(
  id: number,
  timeoutMs = 10_000,
): Promise<Record<string, unknown>> {
  return waitFor(
    (messages) => messages.find((message) => message.id === id),
    timeoutMs,
  );
}

function readForkRequests(): Array<Record<string, unknown>> {
  try {
    return readFileSync(forkLogPath, "utf8")
      .split("\n")
      .filter((line) => line.trim() !== "")
      .map((line) => JSON.parse(line) as Record<string, unknown>);
  } catch {
    return [];
  }
}

beforeEach(() => {
  received = [];
  workspaceDir = mkdtempSync(join(tmpdir(), "bb-muse-fork-checkpoint-"));
  forkLogPath = join(workspaceDir, "forks.jsonl");
  turnsFilePath = join(workspaceDir, "turns.json");
  process.env.FAKE_MUSE_FORK_LOG = forkLogPath;
  process.env.FAKE_MUSE_TURNS_FILE = turnsFilePath;
  output = captureBridgeJsonRpcOutput();
});

afterEach(() => {
  output.restore();
  rmSync(workspaceDir, { recursive: true, force: true });
});

afterAll(() => {
  if (previousExecutable === undefined) {
    delete process.env.BB_MUSE_EXECUTABLE;
  } else {
    process.env.BB_MUSE_EXECUTABLE = previousExecutable;
  }
  if (previousApiKey === undefined) {
    delete process.env.META_API_KEY;
  } else {
    process.env.META_API_KEY = previousApiKey;
  }
  if (previousForkLog === undefined) {
    delete process.env.FAKE_MUSE_FORK_LOG;
  } else {
    process.env.FAKE_MUSE_FORK_LOG = previousForkLog;
  }
  if (previousTurnsFile === undefined) {
    delete process.env.FAKE_MUSE_TURNS_FILE;
  } else {
    process.env.FAKE_MUSE_TURNS_FILE = previousTurnsFile;
  }
});

it("advertises checkpoint fork and passes cutPoint to session/fork", async () => {
  const initId = sendRequest("initialize", {
    protocolVersion: 1,
    client: { name: "bb-fork-checkpoint-test", version: "0.0.1" },
    grammarVersions: [3, 3],
  });
  const initResponse = await waitForResponse(initId);
  expect(initResponse.error).toBeUndefined();
  const initResult = initResponse.result as {
    capabilities: { fork: string };
  };
  expect(initResult.capabilities.fork).toBe("checkpoint");

  const fullOptions = {
    permissionMode: "full",
    permissionScope: "full",
    approvalReviewer: null,
    permissionEscalation: null,
  };

  const startId = sendRequest("thread/start", {
    threadId: "thr_src_fork",
    cwd: workspaceDir,
    instructionMode: "append",
    options: fullOptions,
  });
  const startResponse = await waitForResponse(startId);
  expect(startResponse.error).toBeUndefined();
  const sourceProviderThreadId = (
    startResponse.result as { providerThreadId: string }
  ).providerThreadId;
  expect(sourceProviderThreadId).toBeTruthy();

  const turnId = sendRequest("turn/start", {
    threadId: "thr_src_fork",
    providerThreadId: sourceProviderThreadId,
    clientRequestId: "creq_23456789ab",
    input: [{ type: "text", text: "first turn", mentions: [] }],
    options: fullOptions,
  });
  const turnResponse = await waitForResponse(turnId);
  expect(turnResponse.error).toBeUndefined();

  const checkpointId = await waitFor((messages) => {
    for (const message of messages) {
      if (message.method !== "thread/delta") {
        continue;
      }
      const params = message.params as {
        threadId?: string;
        deltas?: Array<Record<string, unknown>>;
      };
      if (params.threadId !== "thr_src_fork") {
        continue;
      }
      const boundary = params.deltas?.find(
        (delta) =>
          delta.kind === "turn.boundary" && delta.status === "completed",
      );
      if (typeof boundary?.providerCheckpointId === "string") {
        return boundary.providerCheckpointId;
      }
    }
    return undefined;
  });

  // 1) Tip fork omits cutPoint
  const tipForkId = sendRequest("thread/fork", {
    threadId: "thr_fork_tip",
    cwd: workspaceDir,
    instructionMode: "append",
    sourceProviderThreadId,
    options: fullOptions,
  });
  const tipForkResponse = await waitForResponse(tipForkId);
  expect(tipForkResponse.error).toBeUndefined();
  expect(
    (tipForkResponse.result as { providerThreadId: string }).providerThreadId,
  ).not.toBe(sourceProviderThreadId);

  // 2) Checkpoint fork sends cutPoint.lastTurnId
  const cpForkId = sendRequest("thread/fork", {
    threadId: "thr_fork_cp",
    cwd: workspaceDir,
    instructionMode: "append",
    sourceProviderThreadId,
    sourceProviderCheckpointId: checkpointId,
    options: fullOptions,
  });
  const cpForkResponse = await waitForResponse(cpForkId);
  expect(cpForkResponse.error).toBeUndefined();
  expect(
    (cpForkResponse.result as { providerThreadId: string }).providerThreadId,
  ).not.toBe(sourceProviderThreadId);

  // 3) Invalid checkpoint surfaces forkBoundaryInvalid error
  const badForkId = sendRequest("thread/fork", {
    threadId: "thr_fork_bad",
    cwd: workspaceDir,
    instructionMode: "append",
    sourceProviderThreadId,
    sourceProviderCheckpointId: "turn-does-not-exist",
    options: fullOptions,
  });
  const badForkResponse = await waitForResponse(badForkId);
  expect(badForkResponse.error).toMatchObject({
    message: expect.stringContaining("fork boundary invalid"),
  });

  const forkRequests = readForkRequests();
  expect(forkRequests).toHaveLength(3);
  expect(forkRequests[0]).not.toHaveProperty("cutPoint");
  expect(forkRequests[1]).toMatchObject({
    sessionId: sourceProviderThreadId,
    cutPoint: { lastTurnId: checkpointId },
  });
  expect(forkRequests[2]).toMatchObject({
    sessionId: sourceProviderThreadId,
    cutPoint: { lastTurnId: "turn-does-not-exist" },
  });
}, 30_000);
