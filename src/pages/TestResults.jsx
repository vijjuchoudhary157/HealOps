import React, { useState } from 'react';
import reportData from '../data/latest-test-report.json';

export default function TestResults() {
  const [suiteFilter, setSuiteFilter] = useState('all');
  const [statusFilter, setStatusFilter] = useState('all');
  const [search, setSearch] = useState('');

  const summary = reportData?.summary || {
    total_tests: 0,
    passed_tests: 0,
    failed_tests: 0,
    skipped_tests: 0,
    total_suites: 0,
    passed_suites: 0,
    failed_suites: 0,
  };
  const suites = reportData?.suites || [];
  const allTests = suites.flatMap((s) => s.tests || []);

  const filteredTests = allTests.filter((t) => {
    const matchesSuite = suiteFilter === 'all' || t.suite === suiteFilter;
    const normStatus = t.status === 'pending' ? 'skipped' : t.status;
    const matchesStatus = statusFilter === 'all' || normStatus === statusFilter;
    const q = search.trim().toLowerCase();
    const matchesSearch =
      !q ||
      t.title.toLowerCase().includes(q) ||
      t.group.toLowerCase().includes(q) ||
      t.suite.toLowerCase().includes(q);
    return matchesSuite && matchesStatus && matchesSearch;
  });

  const passRate =
    summary.total_tests > 0
      ? Math.round((summary.passed_tests / summary.total_tests) * 1000) / 10
      : 0;

  const formattedDate = reportData?.generated_at
    ? new Date(reportData.generated_at).toLocaleString('en-US', {
        year: 'numeric',
        month: 'short',
        day: 'numeric',
        hour: '2-digit',
        minute: '2-digit',
        timeZoneName: 'short',
      })
    : 'Unknown';

  return (
    <div className="flex flex-col w-full gap-space-lg">
      {/* Honest Snapshot Notice */}
      <div className="p-space-md rounded-xl bg-surface-container-low border border-secondary/30 shadow-sm flex items-start gap-3">
        <span className="material-symbols-outlined text-[24px] text-secondary mt-0.5">fact_check</span>
        <div className="flex flex-col gap-1 text-on-surface">
          <div className="flex items-center gap-2 flex-wrap">
            <span className="font-label-code-sm font-bold uppercase tracking-wider text-secondary px-2 py-0.5 rounded bg-secondary/10">
              Latest Recorded Test Execution
            </span>
            <span className="font-label-code-sm text-outline">|</span>
            <span className="font-label-code-sm text-on-surface-variant">
              Revision: <code className="font-mono text-primary font-bold">{reportData?.source_revision || 'unknown'}</code>
            </span>
            <span className="font-label-code-sm text-outline">|</span>
            <span className="font-label-code-sm text-on-surface-variant">
              Executed: <strong className="text-on-surface">{formattedDate}</strong>
            </span>
          </div>
          <p className="font-body-sm text-body-sm text-on-surface-variant leading-relaxed">
            This view displays the sanitized report generated from the latest recorded automated backend regression run ({reportData?.runner || 'Jest'}). It is a verified static execution snapshot built into the release — not continuous live cloud test execution. Filesystem paths, environment variables, and raw console logs are excluded.
          </p>
        </div>
      </div>

      {/* Header */}
      <div className="flex flex-col lg:flex-row lg:items-center justify-between gap-space-md">
        <div className="flex flex-col gap-1">
          <h1 className="font-headline-xl text-headline-xl text-on-surface tracking-tight">
            Automated Verification &amp; Test Results
          </h1>
          <p className="font-body-md text-body-md text-on-surface-variant">
            Genuine sanitized Jest unit and PostgreSQL integration results across authentication, tasks, incidents, SSRF guards, monitoring, and cloud compatibility.
          </p>
        </div>
        <span className={`px-3 py-1.5 rounded font-label-code-sm font-bold uppercase w-fit ${
          summary.failed_tests === 0
            ? 'bg-tertiary-container/30 text-tertiary border border-tertiary/40'
            : 'bg-error-container/40 text-error border border-error/40'
        }`}>
          {summary.failed_tests === 0 ? `All ${summary.total_tests} Tests Passed` : `${summary.failed_tests} Failing Tests`}
        </span>
      </div>

      {/* KPI Cards */}
      <div className="grid grid-cols-2 md:grid-cols-5 gap-space-md">
        <div className="bg-surface-container-low p-space-md rounded-xl shadow-sm">
          <span className="font-label-code-sm text-outline uppercase">Total Executed</span>
          <div className="font-label-code-lg text-[28px] font-bold text-on-surface mt-1">{summary.total_tests}</div>
          <span className="text-[11px] text-on-surface-variant">Automated specs</span>
        </div>

        <div className="bg-surface-container-low p-space-md rounded-xl shadow-sm">
          <span className="font-label-code-sm text-tertiary uppercase font-semibold">Passed</span>
          <div className="font-label-code-lg text-[28px] font-bold text-tertiary mt-1">{summary.passed_tests}</div>
          <span className="text-[11px] text-tertiary font-semibold">{passRate}% pass rate</span>
        </div>

        <div className="bg-surface-container-low p-space-md rounded-xl shadow-sm">
          <span className="font-label-code-sm text-error uppercase font-semibold">Failed</span>
          <div className="font-label-code-lg text-[28px] font-bold text-error mt-1">{summary.failed_tests}</div>
          <span className="text-[11px] text-on-surface-variant">Regressions detected</span>
        </div>

        <div className="bg-surface-container-low p-space-md rounded-xl shadow-sm">
          <span className="font-label-code-sm text-outline uppercase">Skipped</span>
          <div className="font-label-code-lg text-[28px] font-bold text-on-surface-variant mt-1">{summary.skipped_tests}</div>
          <span className="text-[11px] text-on-surface-variant">Pending / skipped</span>
        </div>

        <div className="bg-surface-container-low p-space-md rounded-xl shadow-sm">
          <span className="font-label-code-sm text-secondary uppercase font-semibold">Test Suites</span>
          <div className="font-label-code-lg text-[28px] font-bold text-secondary mt-1">
            {summary.passed_suites} / {summary.total_suites}
          </div>
          <span className="text-[11px] text-on-surface-variant">Passing suites</span>
        </div>
      </div>

      {/* Suites Breakdown */}
      <div className="grid grid-cols-1 md:grid-cols-3 gap-space-md">
        {suites.map((suite) => (
          <button
            key={suite.name}
            type="button"
            onClick={() => setSuiteFilter(suiteFilter === suite.name ? 'all' : suite.name)}
            className={`p-space-md rounded-xl text-left border transition-all ${
              suiteFilter === suite.name
                ? 'bg-primary-container/20 border-primary'
                : 'bg-surface-container-low border-outline-variant/20 hover:bg-surface-container'
            }`}
          >
            <div className="flex items-center justify-between gap-2">
              <span className="font-mono text-label-code-md font-bold text-on-surface">{suite.name}</span>
              <span className={`px-2 py-0.5 rounded font-label-code-sm text-[11px] font-bold uppercase ${
                suite.failed === 0 ? 'bg-tertiary-container/30 text-tertiary' : 'bg-error-container/40 text-error'
              }`}>
                {suite.passed}/{suite.total} Pass
              </span>
            </div>
            <div className="flex items-center justify-between text-[11px] text-outline mt-2">
              <span>Skipped: {suite.skipped}</span>
              <span>Duration: {suite.duration_ms} ms</span>
            </div>
          </button>
        ))}
      </div>

      {/* Filter Bar + Cases Table */}
      <div className="bg-surface-container-low rounded-xl shadow-md overflow-hidden flex flex-col">
        <div className="p-space-md flex flex-col md:flex-row md:items-center justify-between gap-3 border-b border-outline-variant/20">
          <div className="flex items-center gap-2 flex-wrap">
            {['all', 'passed', 'failed', 'skipped'].map((st) => (
              <button
                key={st}
                onClick={() => setStatusFilter(st)}
                className={`px-3 py-1 rounded font-label-code-sm capitalize transition-all ${
                  statusFilter === st
                    ? 'bg-primary-container text-on-primary font-bold'
                    : 'bg-surface-container text-on-surface-variant hover:text-on-surface'
                }`}
              >
                {st}
              </button>
            ))}
            {suiteFilter !== 'all' && (
              <button
                onClick={() => setSuiteFilter('all')}
                className="px-2.5 py-1 rounded bg-secondary/15 text-secondary font-label-code-sm"
              >
                Suite: {suiteFilter} ✕
              </button>
            )}
          </div>

          <div className="relative sm:w-72">
            <span className="material-symbols-outlined absolute left-2.5 top-2 text-[16px] text-outline">search</span>
            <input
              value={search}
              onChange={(e) => setSearch(e.target.value)}
              placeholder="Filter test cases..."
              className="w-full h-8 pl-8 pr-3 rounded bg-surface-container-lowest text-on-surface font-label-code-sm outline-none focus:ring-1 focus:ring-secondary"
            />
          </div>
        </div>

        <div className="overflow-x-auto">
          <table className="w-full text-left font-body-sm text-body-sm">
            <thead className="bg-surface-container-lowest text-outline font-label-code-sm uppercase">
              <tr>
                <th className="py-2.5 px-4">Status</th>
                <th className="py-2.5 px-3">Suite</th>
                <th className="py-2.5 px-4">Test Case</th>
                <th className="py-2.5 px-4 text-right">Duration</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-outline-variant/15">
              {filteredTests.length === 0 ? (
                <tr>
                  <td colSpan="4" className="py-8 text-center text-outline italic">
                    No test cases match the current filters.
                  </td>
                </tr>
              ) : (
                filteredTests.map((tc, idx) => (
                  <tr key={`${tc.suite}-${idx}`} className="hover:bg-surface-container/50">
                    <td className="py-2.5 px-4">
                      <span className={`px-2 py-0.5 rounded font-label-code-sm text-[11px] font-bold uppercase ${
                        tc.status === 'passed'
                          ? 'bg-tertiary-container/30 text-tertiary'
                          : tc.status === 'failed'
                          ? 'bg-error-container/40 text-error'
                          : 'bg-surface-container text-outline'
                      }`}>
                        {tc.status}
                      </span>
                    </td>
                    <td className="py-2.5 px-3 font-mono text-[12px] text-secondary whitespace-nowrap">
                      {tc.suite}
                    </td>
                    <td className="py-2.5 px-4">
                      <div className="flex flex-col">
                        <span className="font-medium text-on-surface">{tc.title}</span>
                        {tc.group && (
                          <span className="text-[11px] text-outline">{tc.group}</span>
                        )}
                      </div>
                    </td>
                    <td className="py-2.5 px-4 text-right font-mono text-on-surface-variant whitespace-nowrap">
                      {tc.duration_ms} ms
                    </td>
                  </tr>
                ))
              )}
            </tbody>
          </table>
        </div>
      </div>
    </div>
  );
}
