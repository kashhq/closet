import { describe, expect, it, vi } from 'vitest';
import type { TestModule, Vitest } from 'vitest/node';

import FailureSummaryReporter, {
  MAX_FAILURE_LINES,
} from './failure-summary-reporter';

function testModule(failedTests: number, suiteError?: string): TestModule {
  const tests = Array.from({ length: failedTests }, (_, index) => ({
    fullName: `case ${index}`,
    result: () => ({ errors: [{ message: 'expected 1\nsecond line' }] }),
  }));
  return {
    id: 'm1',
    relativeModuleId: 'a.spec.ts',
    errors: () => (suiteError ? [{ message: suiteError }] : []),
    children: { allSuites: () => [], allTests: () => tests },
  } as unknown as TestModule;
}

function reporterFor(coverage: boolean) {
  const log = vi.fn<(text: string) => void>();
  const reporter = new FailureSummaryReporter();
  reporter.onInit({
    config: { root: '/repo', coverage: { enabled: coverage } },
    logger: { log },
  } as unknown as Vitest);
  return { reporter, log };
}

describe('failure summary reporter', () => {
  it('waits for the coverage table when only an error went unhandled', () => {
    const { reporter, log } = reporterFor(true);
    reporter.onTestRunEnd(
      [testModule(0)],
      [{ message: 'late', VITEST_TEST_PATH: '/repo/b.spec.ts' }],
    );
    expect(log).not.toHaveBeenCalled();

    reporter.onFinishedReportCoverage();
    expect(log.mock.calls).toEqual([
      [
        'FAILED: tests 0, suites 0, unhandled errors 1\n  unhandled error in b.spec.ts: late',
      ],
    ]);
  });

  it('prints a failed suite at once, naming the hook that threw', () => {
    const { reporter, log } = reporterFor(true);
    const module = testModule(0, 'Hook timed out');
    reporter.onHookStart({ name: 'beforeAll', entity: module });
    reporter.onTestRunEnd([module], []);
    expect(log.mock.calls[0]?.[0]).toContain(
      'suite failed: a.spec.ts (beforeAll): Hook timed out',
    );
  });

  it('prints at once when a test failed, since no coverage table follows, and caps the list', () => {
    const { reporter, log } = reporterFor(true);
    reporter.onTestRunEnd([testModule(MAX_FAILURE_LINES + 3)], []);
    const printed = log.mock.calls[0]?.[0].split('\n') ?? [];
    expect(printed).toHaveLength(MAX_FAILURE_LINES + 2);
    expect(printed[1]).toBe('  test failed: a.spec.ts > case 0: expected 1');
    expect(printed.at(-1)).toBe('  and 3 more');
  });

  it('prints nothing on a passing run, or without coverage', () => {
    const passing = reporterFor(true);
    passing.reporter.onTestRunEnd([testModule(0)], []);
    passing.reporter.onFinishedReportCoverage();
    const uncovered = reporterFor(false);
    uncovered.reporter.onTestRunEnd([testModule(1)], []);
    expect(passing.log).not.toHaveBeenCalled();
    expect(uncovered.log).not.toHaveBeenCalled();
  });
});
