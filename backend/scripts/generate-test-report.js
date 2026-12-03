const fs = require('fs');
const path = require('path');
const { execSync, spawnSync } = require('child_process');

const repoRoot = path.resolve(__dirname, '..', '..');
const backendDir = path.resolve(repoRoot, 'backend');
const tmpJsonPath = path.resolve(backendDir, '.jest-report.tmp.json');
const outJsonPath = path.resolve(repoRoot, 'src', 'data', 'latest-test-report.json');

function getGitRevision() {
  try {
    return execSync('git rev-parse --short HEAD', { cwd: repoRoot, encoding: 'utf8' }).trim();
  } catch {
    return 'unknown';
  }
}

function normalizeSuiteName(rawPath) {
  if (!rawPath || typeof rawPath !== 'string') return 'unknown-suite';
  const rel = path.relative(backendDir, rawPath).replace(/\\/g, '/');
  return rel.startsWith('..') ? path.basename(rawPath) : rel;
}

function generateReport() {
  if (fs.existsSync(tmpJsonPath)) {
    fs.unlinkSync(tmpJsonPath);
  }

  const jestBin = path.resolve(backendDir, 'node_modules', 'jest', 'bin', 'jest.js');
  const runResult = spawnSync(
    process.execPath,
    [jestBin, '--runInBand', '--json', `--outputFile=${tmpJsonPath}`],
    {
      cwd: backendDir,
      env: { ...process.env, NODE_ENV: 'test' },
      stdio: 'inherit',
    }
  );

  if (!fs.existsSync(tmpJsonPath)) {
    throw new Error(`Jest JSON report was not created (exit status ${runResult.status})`);
  }

  const rawReport = JSON.parse(fs.readFileSync(tmpJsonPath, 'utf8'));
  fs.unlinkSync(tmpJsonPath);

  const suites = (rawReport.testResults || []).map((suite) => {
    const suiteName = normalizeSuiteName(suite.name);
    const tests = (suite.assertionResults || []).map((t) => ({
      suite: suiteName,
      group: Array.isArray(t.ancestorTitles) ? t.ancestorTitles.join(' › ') : '',
      title: String(t.title || ''),
      status: String(t.status || 'unknown'),
      duration_ms: typeof t.duration === 'number' ? t.duration : 0,
    }));

    return {
      name: suiteName,
      status: suite.status || 'unknown',
      duration_ms:
        typeof suite.endTime === 'number' && typeof suite.startTime === 'number'
          ? Math.max(0, suite.endTime - suite.startTime)
          : 0,
      passed: tests.filter((t) => t.status === 'passed').length,
      failed: tests.filter((t) => t.status === 'failed').length,
      skipped: tests.filter((t) => t.status === 'pending' || t.status === 'skipped').length,
      total: tests.length,
      tests,
    };
  });

  const sanitized = {
    report_type: 'latest_recorded_execution',
    runner: 'Jest (backend unit & integration suite)',
    generated_at: new Date().toISOString(),
    source_revision: getGitRevision(),
    success: Boolean(rawReport.success),
    summary: {
      total_tests: rawReport.numTotalTests || 0,
      passed_tests: rawReport.numPassedTests || 0,
      failed_tests: rawReport.numFailedTests || 0,
      skipped_tests: (rawReport.numPendingTests || 0) + (rawReport.numTodoTests || 0),
      total_suites: rawReport.numTotalTestSuites || suites.length,
      passed_suites: rawReport.numPassedTestSuites || 0,
      failed_suites: rawReport.numFailedTestSuites || 0,
    },
    suites,
  };

  fs.mkdirSync(path.dirname(outJsonPath), { recursive: true });
  fs.writeFileSync(outJsonPath, JSON.stringify(sanitized, null, 2) + '\n', 'utf8');

  console.log(
    `Generated sanitized test report: ${sanitized.summary.passed_tests}/${sanitized.summary.total_tests} passed across ${sanitized.summary.total_suites} suites (rev ${sanitized.source_revision})`
  );

  if (runResult.status !== 0) {
    process.exit(runResult.status || 1);
  }
}

generateReport();
