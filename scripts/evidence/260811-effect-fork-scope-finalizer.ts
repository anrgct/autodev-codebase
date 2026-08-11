/**
 * 验证：Effect 的 fork / forkDaemon / scope / finalizer 语义
 *
 * 起因：effect.ts 的「方法 A」（三个独立 runPromise：fork / sleep / interrupt）
 * 实测 finalizer 不运行（flagA.ran = false）。本文件用最小实验定位根因，
 * 并给出正确的两种写法（forkDaemon 跨 scope / 同 scope 内 fork）。
 *
 * ## 核心结论
 *
 * 1. 普通 `Effect.fork` 的子 fiber **绑定父 scope**。`runPromise(fork)` 一完成，
 *    该 scope 关闭，子 fiber 在**启动前**就被取消 —— 从未执行 gen 体，
 *    `addFinalizer` 没机会跑，所以没有 finalizer 可触发。
 * 2. 这不是「时间不够」：等 10s 子 fiber 依然 started=false。
 *    被取消的 fiber 不会进事件循环等调度，而是直接判死，等多久都不会启动。
 * 3. 后续跨 runPromise 的 sleep / interrupt 都是对着死 fiber 操作，全是 no-op。
 * 4. `Effect.forkDaemon` 让子 fiber **脱离父 scope**，跨 runPromise 独立存活。
 * 5. forkDaemon 返回时，子 fiber 已**同步执行到第一个异步挂起点**（finalizer
 *    已注册），所以不需要额外 sleep 等它注册 —— 直接 interrupt 即可命中。
 * 6. 跨 runPromise interrupt 一个 daemon fiber 能成功触发它**已注册**的 finalizer。
 *    （interrupt 只运行已注册的 finalizer；没注册的不会被运行。）
 * 7. 普通 fork 想管理子 fiber，必须把 fork / sleep / interrupt 放进**同一个
 *    runPromise（同一 scope）**，让 scope 活到子 fiber 跑起来。
 *
 * ## 实验对照
 *
 * | 实验 | 场景 | 期望 | 结论 |
 * |------|------|------|------|
 * | exp1 | 普通 fork + 3 个独立 runPromise（方法 A） | started=false, ran=false | 子 fiber 未启动就死 |
 * | exp2 | 普通 fork + 等 500ms | started=false, ran=false | 给时间也没用 |
 * | exp3 | forkDaemon + 等 2.5s 自然完成 | started=true, ran=true | daemon 跨 scope 存活并完成 |
 * | exp4 | forkDaemon + 跨 runPromise interrupt | started=true, ran=true | interrupt 生效，无需等待 |
 * | exp5 | 同 scope 内普通 fork + interrupt（方法 B） | started=true, ran=true | 同 scope 是普通 fork 正确用法 |
 *
 * ## 用法
 *
 *   npx tsx scripts/evidence/260811-effect-fork-scope-finalizer.ts
 *
 * ## 判定标准
 *
 *   每个实验打印 started / ran 两个标记，与上表「期望」一致 → ✅，否则 ❌。
 *
 * ## 关联
 *
 *   原始问题代码: effect.ts（方法 A–D）
 *   探索过程临时文件: effect-test.ts（可删）
 */

import { Effect, Fiber } from "effect";

// ---------------------------------------------------------------------------
// 工具：构造一个「注册 finalizer 后挂起 2s」的 scoped 程序
// ---------------------------------------------------------------------------

interface Result {
  /** 子 fiber 是否执行过 gen 体（addFinalizer 之前那行） */
  started: boolean;
  /** finalizer 是否运行 */
  ran: boolean;
}

function makeProg(r: Result) {
  return Effect.scoped(
    Effect.gen(function* (_) {
      r.started = true; // 标记：子 fiber 真的跑起来了
      yield* _(
        Effect.addFinalizer(() =>
          Effect.sync(() => {
            r.ran = true;
          }),
        ),
      );
      // 挂起 2s（用 async 模拟可取消的等待，贴近 effect.ts 的写法）
      yield* _(
        Effect.async<void>((resume) => {
          const t = setTimeout(() => resume(Effect.succeed(undefined)), 2000);
          return Effect.sync(() => clearTimeout(t));
        }),
      );
    }),
  );
}

const sleep = (ms: number) => new Promise<void>((res) => setTimeout(res, ms));

interface ExpOutcome {
  label: string;
  started: boolean;
  ran: boolean;
  expectStarted: boolean;
  expectRan: boolean;
}

function judge(o: ExpOutcome): boolean {
  const ok = o.started === o.expectStarted && o.ran === o.expectRan;
  console.log(
    `  started=${o.started}(期望${o.expectStarted})  ran=${o.ran}(期望${o.expectRan})  → ${ok ? '✅' : '❌'}`,
  );
  return ok;
}

// ---------------------------------------------------------------------------
// exp1：普通 fork + 三个独立 runPromise（effect.ts 方法 A 复现）
// ---------------------------------------------------------------------------

async function exp1(): Promise<boolean> {
  console.log('\n===== exp1：普通 fork + 三个独立 runPromise（方法 A）=====');
  const r: Result = { started: false, ran: false };

  const fib = await Effect.runPromise(Effect.fork(makeProg(r))); // ① scope 在此关闭
  await Effect.runPromise(Effect.sleep('30 millis'));            // ② 全新 scope，与子 fiber 无关
  await Effect.runPromise(Fiber.interrupt(fib));                 // ③ 死 fiber，no-op

  return judge({
    label: 'exp1',
    started: r.started,
    ran: r.ran,
    expectStarted: false,
    expectRan: false,
  });
}

// ---------------------------------------------------------------------------
// exp2：普通 fork + 等 500ms（证伪「时间不够」假设）
// ---------------------------------------------------------------------------

async function exp2(): Promise<boolean> {
  console.log('\n===== exp2：普通 fork + 等 500ms（给足时间）=====');
  const r: Result = { started: false, ran: false };

  await Effect.runPromise(Effect.fork(makeProg(r))); // scope 立即关闭，子 fiber 判死
  await sleep(500);                                  // 给足时间

  return judge({
    label: 'exp2',
    started: r.started,
    ran: r.ran,
    expectStarted: false,
    expectRan: false,
  });
}

// ---------------------------------------------------------------------------
// exp3：forkDaemon + 等 2.5s 自然完成（daemon 跨 scope 存活）
// ---------------------------------------------------------------------------

async function exp3(): Promise<boolean> {
  console.log('\n===== exp3：forkDaemon + 等待自然完成 =====');
  const r: Result = { started: false, ran: false };

  await Effect.runPromise(Effect.forkDaemon(makeProg(r))); // runPromise 结束后子 fiber 继续跑
  await sleep(2500);                                       // 等 2s async 自然完成 + finalizer

  return judge({
    label: 'exp3',
    started: r.started,
    ran: r.ran,
    expectStarted: true,
    expectRan: true,
  });
}

// ---------------------------------------------------------------------------
// exp4：forkDaemon + 跨 runPromise interrupt（无需等待）
// ---------------------------------------------------------------------------

async function exp4(): Promise<boolean> {
  console.log('\n===== exp4：forkDaemon + 跨 runPromise interrupt =====');
  const r: Result = { started: false, ran: false };

  // forkDaemon 返回时子 fiber 已同步执行到 sleep 挂起点，finalizer 已注册
  const fib = await Effect.runPromise(Effect.forkDaemon(makeProg(r)));
  await Effect.runPromise(Fiber.interrupt(fib)); // 直接 interrupt，命中已注册 finalizer

  return judge({
    label: 'exp4',
    started: r.started,
    ran: r.ran,
    expectStarted: true,
    expectRan: true,
  });
}

// ---------------------------------------------------------------------------
// exp5：同 scope 内普通 fork + interrupt（effect.ts 方法 B）
// ---------------------------------------------------------------------------

async function exp5(): Promise<boolean> {
  console.log('\n===== exp5：同 scope 内普通 fork + interrupt（方法 B）=====');
  const r: Result = { started: false, ran: false };

  await Effect.runPromise(
    Effect.gen(function* (_) {
      const fib = yield* _(Effect.fork(makeProg(r)));
      yield* _(Effect.sleep('30 millis')); // 留在同一 scope 内，子 fiber 有机会启动
      yield* _(Fiber.interrupt(fib));      // 子 fiber 活着且已注册 finalizer → 生效
    }),
  );

  return judge({
    label: 'exp5',
    started: r.started,
    ran: r.ran,
    expectStarted: true,
    expectRan: true,
  });
}

// ---------------------------------------------------------------------------
// main
// ---------------------------------------------------------------------------

async function main() {
  const outcomes = [
    { label: 'exp1', passed: await exp1() },
    { label: 'exp2', passed: await exp2() },
    { label: 'exp3', passed: await exp3() },
    { label: 'exp4', passed: await exp4() },
    { label: 'exp5', passed: await exp5() },
  ];

  console.log('\n========== 汇总 ==========');
  for (const o of outcomes) {
    console.log(`  ${o.label}: ${o.passed ? '✅ 通过' : '❌ 失败'}`);
  }
  const allPassed = outcomes.every((o) => o.passed);
  console.log(
    `\n总体: ${
      allPassed
        ? '✅ 全部符合预期：普通 fork 绑 scope、forkDaemon 脱离 scope、同 scope 内 fork 可管理'
        : '❌ 存在未通过项'
    }`,
  );
  if (!allPassed) process.exitCode = 1;
}

main();
