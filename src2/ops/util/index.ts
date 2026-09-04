/**
 * util 域转换步骤：collect / fromIterable（设计 §5.2 / D18）
 *
 * `Stream<T>` 与 `T` 是不同的契约种类，两者之间必须经过显式转换节点：
 *   - collect.*：Stream<T> → T[]（终结消费，物化）
 *   - fromIterable.*：T[] → Stream<T>（流源头）
 *
 * 转换节点按元素契约注册（kind 含元素名，如 util.collect.chunk），
 * 经 StepRegistry 走统一编译路径；它们是结构原语，defaultPinned=true
 * （remove 一个 collect 会让流无人消费，编译期即报错）。
 */
import { Effect, Schema, Stream } from "effect";
import type { StepDeclaration } from "../../kernel/step/api";
import { streamOf, type ContractDef } from "../../contracts/contract";
import type { StreamOf } from "../../contracts/stream";

const NoParams = Schema.Struct({});
export type NoParams = Schema.Schema.Type<typeof NoParams>;

/** 为指定元素契约构造 collect 转换步骤声明（Stream<T> → T[]） */
export function collectStepFor<T>(
  kind: string,
  elemContract: ContractDef<T>,
): StepDeclaration<StreamOf<T>, ReadonlyArray<T>, NoParams, never> {
  return {
    kind,
    input: streamOf(elemContract),
    output: {
      contractId: `${elemContract.contractId}.array`,
      version: elemContract.version,
      schema: Schema.Array(elemContract.schema),
    },
    params: { schema: NoParams, default: {} },
    requires: [],
    onFailure: "fail",
    emits: [],
    defaultPinned: true, // 转换节点是结构边界，默认禁止 remove
    mode: "step",
    run: (input) =>
      Stream.runCollect(input as unknown as Stream.Stream<T, any, any>).pipe(
        Effect.map((chunks) => Array.from(chunks as unknown as ReadonlyArray<T>)),
      ) as unknown as Effect.Effect<ReadonlyArray<T>, never, never>,
  };
}

/** 为指定元素契约构造 fromIterable 转换步骤声明（T[] → Stream<T>） */
export function fromIterableStepFor<T>(
  kind: string,
  elemContract: ContractDef<T>,
): StepDeclaration<ReadonlyArray<T>, StreamOf<T>, NoParams, never> {
  return {
    kind,
    input: {
      contractId: `${elemContract.contractId}.array`,
      version: elemContract.version,
      schema: Schema.Array(elemContract.schema),
    },
    output: streamOf(elemContract),
    params: { schema: NoParams, default: {} },
    requires: [],
    onFailure: "fail",
    emits: [],
    defaultPinned: true,
    mode: "step",
    run: (input) =>
      Effect.succeed(Stream.fromIterable(input)) as unknown as Effect.Effect<StreamOf<T>, never, never>,
  };
}
