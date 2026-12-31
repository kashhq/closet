// Names what failed as the last thing in a coverage run's log (#1539). Vitest prints its summary,
// then the per-file coverage table. It skips the table when a test or a suite failed, so a run
// that only had an unhandled error ends in a table that names nothing, and a log tail cannot say
// what broke. Listed beside the default reporters in vitest.config.mts; silent without coverage
// and on a passing run.

import { relative } from 'node:path';

import type { SerializedError } from 'vitest';
import type {
  ReportedHookContext,
  Reporter,
  TestModule,
  TestSuite,
  Vitest,
} from 'vitest/node';

export const MAX_FAILURE_LINES = 20;
const MAX_LINE_LENGTH = 200;

function line(where: string, error: SerializedError | undefined): string {
  const [message = ''] = (error?.message ?? '').split('\n');
  return `  ${where}: ${message}`.slice(0, MAX_LINE_LENGTH);
}

function testLines(module: TestModule): string[] {
  return Array.from(module.children.allTests('failed'), (test) =>
    line(
      `test failed: ${module.relativeModuleId} > ${test.fullName}`,
      test.result().errors?.[0],
    ),
  );
}

function unhandledLine(root: string, error: SerializedError): string {
  const path = error.VITEST_TEST_PATH;
  const from = typeof path === 'string' ? ` in ${relative(root, path)}` : '';
  return line(`unhandled error${from}`, error);
}

export default class FailureSummaryReporter implements Reporter {
  private vitest: Vitest | undefined;
  /** Hooks that started and never ended, by entity id: a hook that throws reports no end. */
  private readonly openHooks = new Map<string, Set<string>>();
  private pending: string[] = [];

  onInit(vitest: Vitest): void {
    this.vitest = vitest;
  }

  onTestRunStart(): void {
    this.openHooks.clear();
    this.pending = [];
  }

  onHookStart({ entity, name }: ReportedHookContext): void {
    const hooks = this.openHooks.get(entity.id) ?? new Set<string>();
    this.openHooks.set(entity.id, hooks.add(name));
  }

  onHookEnd({ entity, name }: ReportedHookContext): void {
    this.openHooks.get(entity.id)?.delete(name);
  }

  onTestRunEnd(
    testModules: ReadonlyArray<TestModule>,
    unhandledErrors: ReadonlyArray<SerializedError>,
  ): void {
    if (!this.vitest?.config.coverage.enabled) {
      return;
    }
    const { root } = this.vitest.config;
    const suites = testModules.flatMap((module) => this.suiteLines(module));
    const tests = testModules.flatMap(testLines);
    const unhandled = unhandledErrors.map((error) =>
      unhandledLine(root, error),
    );

    // Tests last: they are the many, and the cap must not hide the other two.
    const failures = [...unhandled, ...suites, ...tests];
    if (failures.length === 0) {
      return;
    }
    const rest = failures.length - MAX_FAILURE_LINES;
    this.pending = [
      `FAILED: tests ${tests.length}, suites ${suites.length}, unhandled errors ${unhandled.length}`,
      ...failures.slice(0, MAX_FAILURE_LINES),
      ...(rest > 0 ? [`  and ${rest} more`] : []),
    ];
    // A failed test or suite means Vitest skips the coverage report (reportOnFailure is off),
    // so no later hook runs.
    if (tests.length + suites.length > 0) {
      this.print();
    }
  }

  /** The module itself and each of its suites that failed outside a test. */
  private suiteLines(module: TestModule): string[] {
    const file = module.relativeModuleId;
    const named: [string, TestModule | TestSuite][] = [[file, module]];
    for (const suite of module.children.allSuites()) {
      named.push([`${file} > ${suite.fullName}`, suite]);
    }
    return named.flatMap(([name, suite]) => {
      const [error] = suite.errors();
      if (!error) {
        return [];
      }
      const hooks = [...(this.openHooks.get(suite.id) ?? [])].join(', ');
      return [line(`suite failed: ${name}${hooks && ` (${hooks})`}`, error)];
    });
  }

  /** Vitest calls this after the coverage table; it is not in the Reporter type. */
  onFinishedReportCoverage(): void {
    this.print();
  }

  private print(): void {
    if (this.pending.length > 0) {
      this.vitest?.logger.log(this.pending.join('\n'));
      this.pending = [];
    }
  }
}
