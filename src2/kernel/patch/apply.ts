/**
 * Patch 应用 —— 把 PlanPatch 序列应用到 Sequence（设计 §6.2 / §6.4）
 *
 * applyPatches 是纯结构变换（remove/replace/insertAfter/setParams），
 * 只做 pinned 检查和 kind 查找；契约兼容性校验在 PlanCompiler pure compile 阶段做
 *（设计 §6.4：所有错误在运行副作用之前暴露）。
 *
 * 错误以 ContractViolation(phase: "compile") 抛出，由 Surface 归并。
 */
import { ContractViolation } from "../../probes/schema-proto";
import type { StepNode } from "../step/node";
import { makeStepNode } from "../step/node";
import type { Sequence } from "../plan/sequence";
import type { PlanPatch } from "./schema";
import type { StepRegistry } from "../step/registry";
import type { AnyStepDeclaration } from "../step/api";

/** 应用一组 patch，返回新 Sequence（不可变，原 Sequence 不变） */
export function applyPatches(
  seq: Sequence,
  patches: ReadonlyArray<PlanPatch>,
  registry: StepRegistry,
): Sequence {
  let nodes: StepNode[] = [...seq.nodes];
  for (const patch of patches) {
    nodes = applyOne(nodes, patch, registry);
  }
  return { nodes };
}

function applyOne(
  nodes: StepNode[],
  patch: PlanPatch,
  registry: StepRegistry,
): StepNode[] {
  switch (patch.op) {
    case "remove":
      return applyRemove(nodes, patch.node);
    case "replace":
      return applyReplace(nodes, patch.node, patch.with, patch.params, registry);
    case "insertAfter":
      return applyInsertAfter(nodes, patch.node, patch.step, patch.id, patch.params, registry);
    case "setParams":
      return applySetParams(nodes, patch.node, patch.params);
  }
}

function findIndex(nodes: StepNode[], id: string): number {
  const idx = nodes.findIndex((n) => n.id === id);
  if (idx < 0) {
    throw new ContractViolation({
      message: `patch target node not found: ${id}`,
      phase: "compile",
      contractId: id,
    });
  }
  return idx;
}

function ensureNotPinned(node: StepNode): void {
  if (node.pinned) {
    throw new ContractViolation({
      message: `cannot modify pinned node: ${node.id}`,
      phase: "compile",
      contractId: node.id,
    });
  }
}

function requireDecl(registry: StepRegistry, kind: string): AnyStepDeclaration {
  const decl = registry.get(kind);
  if (!decl) {
    throw new ContractViolation({
      message: `unknown step kind in patch: ${kind}`,
      phase: "compile",
      contractId: kind,
    });
  }
  return decl;
}

function nodeFromDecl(
  decl: AnyStepDeclaration,
  id: string,
  params: unknown,
): StepNode {
  return makeStepNode(
    id,
    {
      kind: decl.kind,
      input: { contractId: decl.input.contractId, version: decl.input.version },
      output: { contractId: decl.output.contractId, version: decl.output.version },
      requires: decl.requires,
      onFailure: decl.onFailure,
      emits: decl.emits,
      defaultPinned: decl.defaultPinned,
    },
    { params: params ?? decl.params.default },
  );
}

function applyRemove(nodes: StepNode[], id: string): StepNode[] {
  const idx = findIndex(nodes, id);
  ensureNotPinned(nodes[idx]);
  return nodes.filter((_, i) => i !== idx);
}

function applyReplace(
  nodes: StepNode[],
  id: string,
  withKind: string,
  params: unknown,
  registry: StepRegistry,
): StepNode[] {
  const idx = findIndex(nodes, id);
  ensureNotPinned(nodes[idx]);
  const decl = requireDecl(registry, withKind);
  const newNode = nodeFromDecl(decl, id, params);
  return nodes.map((n, i) => (i === idx ? newNode : n));
}

function applyInsertAfter(
  nodes: StepNode[],
  anchorId: string,
  stepKind: string,
  newId: string | undefined,
  params: unknown,
  registry: StepRegistry,
): StepNode[] {
  const idx = findIndex(nodes, anchorId);
  const decl = requireDecl(registry, stepKind);
  const newNode = nodeFromDecl(decl, newId ?? stepKind, params);
  return [...nodes.slice(0, idx + 1), newNode, ...nodes.slice(idx + 1)];
}

function applySetParams(nodes: StepNode[], id: string, params: unknown): StepNode[] {
  const idx = findIndex(nodes, id);
  return nodes.map((n, i) => (i === idx ? { ...n, params } : n));
}
