import { describe, it, expect } from "vitest";
import { Effect, Schema } from "effect";
import {
  Contract,
  Unauthorized,
  RateLimited,
  Transient,
  MalformedResponse,
  ContextLengthExceeded,
  ResourceUnavailable,
  ModelLoadFailed,
  ContractViolation,
  BudgetExhausted,
  Cancelled,
  DOMAIN_ERROR_TAGS,
  DEFAULT_ERROR_STRATEGY,
  ErrorStrategy,
  mergeRuntimeError,
  runAtSurface,
  RunReport,
  errorToReport,
  type DomainError,
} from "../schema-proto";

const allErrors: ReadonlyArray<() => DomainError> = [
  () => new Unauthorized({ message: "m" }),
  () => new RateLimited({ message: "m", retryAfterMs: 100 }),
  () => new Transient({ message: "m" }),
  () => new MalformedResponse({ message: "m" }),
  () => new ContextLengthExceeded({ message: "m" }),
  () => new ResourceUnavailable({ message: "m" }),
  () => new ModelLoadFailed({ message: "m" }),
  () => new ContractViolation({ message: "m", phase: "runtime" }),
  () => new BudgetExhausted({ message: "m", budgetKind: "calls", consumed: 1, limit: 10 }),
  () => new Cancelled({ message: "m" }),
];

describe("P0.2 Schema: Contract", () => {
  it("round-trips encode/decode", () => {
    const value = { contractId: "search.query", version: 2 };
    const enc = Schema.encodeSync(Contract)(value);
    const dec = Schema.decodeUnknownSync(Contract)(enc);
    expect(dec).toEqual(value);
  });

  it("rejects missing version", () => {
    expect(() => Schema.decodeUnknownSync(Contract)({ contractId: "x" })).toThrow();
  });
});

describe("P0.2 Schema: 10 domain errors", () => {
  it("each error carries its closed-set _tag", () => {
    const tags = allErrors.map((f) => f()._tag);
    expect(tags).toEqual(DOMAIN_ERROR_TAGS);
    expect(new Set(tags).size).toBe(10);
  });

  it("DEFAULT_ERROR_STRATEGY covers all 10 tags with valid strategies", () => {
    const valid = new Set(["no-retry", "retry", "restructure", "wait-slot", "fail-compile", "terminate", "propagate"]);
    for (const tag of DOMAIN_ERROR_TAGS) {
      const strat = DEFAULT_ERROR_STRATEGY[tag];
      expect(strat, `strategy for ${tag}`).toBeDefined();
      expect(valid.has(strat), `strategy ${strat} for ${tag}`).toBe(true);
    }
  });
});

describe("P0.2 Schema: mergeRuntimeError (D0-3 single merge point)", () => {
  it("maps TimeoutException -> Transient", () => {
    const e = mergeRuntimeError({ _tag: "TimeoutException", message: "slow" });
    expect(e._tag).toBe("Transient");
    expect(e.message).toBe("slow");
  });

  it("maps ParseError -> ContractViolation(phase: runtime)", () => {
    const e = mergeRuntimeError({ _tag: "ParseError", message: "bad json" });
    expect(e._tag).toBe("ContractViolation");
    expect((e as ContractViolation).phase).toBe("runtime");
  });

  it("maps unknown tag -> Transient with [tag] prefix preserved", () => {
    const e = mergeRuntimeError({ _tag: "SomeWeirdRuntimeError", message: "boom" });
    expect(e._tag).toBe("Transient");
    expect(e.message).toBe("[SomeWeirdRuntimeError] boom");
  });

  it("passes through known domain tags (rebuilds instance)", () => {
    const e = mergeRuntimeError({ _tag: "Unauthorized", message: "no key" });
    expect(e._tag).toBe("Unauthorized");
    expect(e.message).toBe("no key");
  });

  it("rebuilds ContractViolation preserving phase", () => {
    const e = mergeRuntimeError({ _tag: "ContractViolation", message: "x", phase: "compile" });
    expect((e as ContractViolation).phase).toBe("compile");
  });
});

describe("P0.2 Schema: runAtSurface (唯一 runPromise + 归并出口)", () => {
  it("returns value on success", async () => {
    const r = await runAtSurface(Effect.succeed(42));
    expect(r.ok).toBe(true);
    if (r.ok) expect(r.value).toBe(42);
  });

  it("merges domain error through either", async () => {
    const r = await runAtSurface(Effect.fail(new Unauthorized({ message: "bad key" })));
    expect(r.ok).toBe(false);
    if (!r.ok) {
      expect(r.error._tag).toBe("Unauthorized");
      expect(r.error.message).toBe("bad key");
    }
  });

  it("merges Effect's TimeoutException -> Transient", async () => {
    const slow = Effect.timeout("10 millis")(Effect.never);
    const r = await runAtSurface(slow);
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.error._tag).toBe("Transient");
  });
});

describe("P0.2 Schema: RunReport first version", () => {
  it("round-trips a success report", () => {
    const report = {
      runId: "r1",
      planId: "search.default",
      planVersion: 1,
      startedAt: 1700000000000,
      durationMs: 123,
      status: "success" as const,
      counts: { candidates: 100, hits: 20, deduped: 18, cacheSkipped: 0, failed: 0 },
    };
    const enc = Schema.encodeSync(RunReport)(report);
    const dec = Schema.decodeUnknownSync(RunReport)(enc);
    expect(dec.runId).toBe("r1");
    expect(dec.status).toBe("success");
    expect(dec.error).toBeUndefined();
  });

  it("round-trips a failed report with error", () => {
    const err = new Unauthorized({ message: "no key" });
    const report = {
      runId: "r2",
      planId: "search.default",
      planVersion: 1,
      startedAt: 1700000000000,
      durationMs: 5,
      status: "failed" as const,
      counts: { candidates: 0, hits: 0, deduped: 0, cacheSkipped: 0, failed: 1 },
      error: errorToReport(err),
    };
    const dec = Schema.decodeUnknownSync(RunReport)(Schema.encodeSync(RunReport)(report));
    expect(dec.status).toBe("failed");
    expect(dec.error?.tag).toBe("Unauthorized");
    expect(dec.error?.message).toBe("no key");
  });

  it("rejects unknown status literal", () => {
    expect(() =>
      Schema.decodeUnknownSync(RunReport)({
        runId: "r",
        planId: "p",
        planVersion: 1,
        startedAt: 1,
        durationMs: 1,
        status: "weird",
        counts: { candidates: 0, hits: 0, deduped: 0, cacheSkipped: 0, failed: 0 },
      }),
    ).toThrow();
  });
});

// 静态断言：ErrorStrategy literal 与映射表类型一致
void (ErrorStrategy as Schema.Schema<ErrorStrategy>);
