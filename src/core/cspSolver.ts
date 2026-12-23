import type { CspSolveStats } from '../types/pinConflict';

export interface CspVariable<T> {
  id: string;
  /** 有序值域：越靠前的值优先尝试，保证求解确定性 */
  domain: T[];
  /** 可选一元谓词，在搜索前用于域裁剪 */
  unary?: (value: T) => boolean;
}

export interface CspConstraint<T = unknown> {
  id: string;
  scope: string[];
  check: (assignment: Record<string, T>) => boolean;
}

export interface CspProblem<T> {
  variables: CspVariable<T>[];
  constraints: CspConstraint<T>[];
}

export interface CspSolution<T> {
  assignment: Record<string, T>;
  stats: CspSolveStats;
}

/**
 * 通用有限域 CSP 求解器：
 * 1) 一元域裁剪（变量 unary 谓词 + 单变量约束）；
 * 2) MRV（最小剩余值）变量选择；
 * 3) 回溯 + 已赋值约束检查；
 * 4) 删除法 MUS（最小不可满足子集）提取。
 */
export class CspSolver<T> {
  private readonly variables: CspVariable<T>[];
  private readonly constraints: CspConstraint<T>[];
  private stats: CspSolveStats = { nodesVisited: 0, backtracks: 0, prunedValues: 0 };

  constructor(problem: CspProblem<T>) {
    this.variables = problem.variables;
    this.constraints = problem.constraints;
  }

  /** 一元域裁剪：返回裁剪后的值域副本，不修改原始 problem */
  pruneDomains(): Map<string, T[]> {
    const domains = new Map<string, T[]>();
    for (const variable of this.variables) {
      let values = [...variable.domain];
      if (variable.unary) {
        const before = values.length;
        values = values.filter((value) => variable.unary!(value));
        this.stats.prunedValues += before - values.length;
      }
      domains.set(variable.id, values);
    }

    for (const constraint of this.constraints) {
      if (constraint.scope.length !== 1) continue;
      const variableId = constraint.scope[0];
      const domain = domains.get(variableId);
      if (!domain) continue;
      const before = domain.length;
      const kept = domain.filter((value) =>
        constraint.check({ [variableId]: value } as Record<string, T>),
      );
      this.stats.prunedValues += before - kept.length;
      domains.set(variableId, kept);
    }

    return domains;
  }

  solve(): CspSolution<T> | null {
    this.stats = { nodesVisited: 0, backtracks: 0, prunedValues: 0 };
    const domains = this.pruneDomains();
    for (const domain of domains.values()) {
      if (domain.length === 0) return null;
    }

    const constraintsByVar = new Map<string, CspConstraint<T>[]>();
    for (const variable of this.variables) constraintsByVar.set(variable.id, []);
    for (const constraint of this.constraints) {
      for (const variableId of constraint.scope) {
        constraintsByVar.get(variableId)?.push(constraint);
      }
    }

    const assignment: Record<string, T> = {};
    const assigned = new Set<string>();

    const isConsistent = (variableId: string): boolean => {
      const related = constraintsByVar.get(variableId) ?? [];
      for (const constraint of related) {
        if (constraint.scope.length <= 1) continue; // 已在域裁剪阶段处理
        if (constraint.scope.every((id) => assigned.has(id))) {
          if (!constraint.check(assignment)) return false;
        }
      }
      return true;
    };

    const search = (): boolean => {
      this.stats.nodesVisited++;

      // MRV：选择剩余合法值最少的未赋值变量，平局按变量声明顺序
      let chosenId: string | null = null;
      let chosenSize = Number.POSITIVE_INFINITY;
      for (const variable of this.variables) {
        if (assigned.has(variable.id)) continue;
        const size = domains.get(variable.id)!.length;
        if (size === 0) return false;
        if (size < chosenSize) {
          chosenId = variable.id;
          chosenSize = size;
        }
      }
      if (chosenId === null) return true;

      const values = [...domains.get(chosenId)!];
      for (const value of values) {
        assignment[chosenId] = value;
        assigned.add(chosenId);
        if (isConsistent(chosenId) && search()) return true;
        assigned.delete(chosenId);
        delete assignment[chosenId];
        this.stats.backtracks++;
      }
      return false;
    };

    if (!search()) return null;
    return { assignment: { ...assignment }, stats: { ...this.stats } };
  }

  isSatisfiable(): boolean {
    return this.solve() !== null;
  }

  private isSatisfiableWith(constraints: CspConstraint<T>[]): boolean {
    const subSolver = new CspSolver<T>({ variables: this.variables, constraints });
    return subSolver.solve() !== null;
  }

  /**
   * 删除法 MUS 提取：从全量约束出发逐条试删，
   * 若删除后仍不可满足则永久剔除该约束，最终得到极小不可满足子集。
   */
  extractMUS(constraints: CspConstraint<T>[] = this.constraints): string[] {
    if (this.isSatisfiableWith(constraints)) return [];
    let active = [...constraints];
    for (const candidate of constraints) {
      if (!active.includes(candidate)) continue;
      const trial = active.filter((constraint) => constraint !== candidate);
      if (!this.isSatisfiableWith(trial)) {
        active = trial;
      }
    }
    return active.map((constraint) => constraint.id);
  }
}
