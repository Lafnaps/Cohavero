// Compare a complete `npm test` log (Node `spec` or `TAP` reporter, or `spec` + `--tap <file>`)
// against `tests/test-baseline-registry.json`. Fails closed on empty, truncated,
// incomplete, ambiguous, or unsupported logs, and on ANY new failure (including suite
// hook failures), new skip, or cancelled increase.
import fs from 'node:fs';
import path from 'node:path';
import {fileURLToPath} from 'node:url';

const testsDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const registryPath = path.join(testsDir, 'test-baseline-registry.json');

export const normalizeTestName = (name) =>
  name.trim().replace(/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/gi, '<UUID>');

function readTapYamlBlock(lines, startIndex) {
  let i = startIndex;
  if (i >= lines.length || !/^\s+---$/.test(lines[i])) {
    return {isSuite: false, failureType: '', endIndex: startIndex - 1};
  }
  i++;
  let isSuite = false;
  let failureType = '';
  while (i < lines.length) {
    const l = lines[i];
    if (/^\s+\.\.\.$/.test(l)) return {isSuite, failureType, endIndex: i};
    if (/^\s+type:\s*['"]?suite['"]?\s*$/.test(l)) isSuite = true;
    const ft = l.match(/^\s+failureType:\s*['"]?([A-Za-z0-9_]+)['"]?\s*$/);
    if (ft) failureType = ft[1];
    i++;
  }
  return {isSuite, failureType, endIndex: i - 1};
}

export function parseNodeTestLog(logText) {
  if (typeof logText !== 'string' || !logText.trim()) {
    return {ok: false, format: 'unknown', formatError: 'Empty test log'};
  }
  const lines = logText.split(/\r?\n/);

  const isTap = lines.some((l) => /^TAP version \d+/.test(l));
  const hasSpecSummary = lines.some((l) => /^ℹ tests \d+$/.test(l));

  if (isTap) {
    const summary = {};
    const failed = new Set();
    const skipped = new Set();
    const passed = new Set();
    let passLines = 0;
    let notOkLines = 0;
    let skippedLines = 0;
    let todoLines = 0;
    let suiteLines = 0;

    for (let i = 0; i < lines.length; i++) {
      const l = lines[i].trim();
      const s = l.match(/^# (tests|suites|pass|fail|cancelled|skipped|todo) (\d+)$/);
      if (s) {
        summary[s[1]] = Number(s[2]);
        continue;
      }
      const outcome = l.match(/^(not ok|ok) \d+ - (.+?)(?:\s*#\s*(SKIP|TODO)(?:\b.*|$))?$/);
      if (!outcome) continue;
      const yaml = readTapYamlBlock(lines, i + 1);
      if (yaml.endIndex >= i + 1) i = yaml.endIndex;
      const status = outcome[1];
      const name = normalizeTestName(outcome[2]);
      const directive = outcome[3] || '';
      if (yaml.isSuite) {
        suiteLines++;
        // Record direct suite failures (e.g. `after()`/`before()` hookFailed) while
        // avoiding double-counting suites that only failed due to already-recorded child tests.
        if (status === 'not ok' && !directive && yaml.failureType !== 'subtestsFailed') {
          failed.add(name);
        }
        continue;
      }
      if (directive === 'SKIP') {
        skippedLines++;
        skipped.add(name);
      } else if (directive === 'TODO') {
        todoLines++;
      } else if (status === 'not ok') {
        notOkLines++;
        failed.add(name);
      } else {
        passLines++;
        passed.add(name);
      }
    }

    for (const k of ['tests', 'pass', 'fail', 'cancelled', 'skipped']) {
      if (!Number.isSafeInteger(summary[k])) {
        return {ok: false, format: 'tap', formatError: `Truncated TAP log: missing # ${k} summary`};
      }
    }
    const todoCount = summary.todo || 0;
    const accounted = summary.pass + summary.fail + summary.cancelled + summary.skipped + todoCount;
    if (summary.tests <= 0 || accounted !== summary.tests) {
      return {
        ok: false,
        format: 'tap',
        formatError: `Inconsistent TAP summary: tests=${summary.tests}, sum=${accounted}`,
      };
    }
    const expectedNotOk = summary.fail + summary.cancelled;
    if (passLines !== summary.pass) {
      return {
        ok: false,
        format: 'tap',
        formatError: `Incomplete TAP log: parsed ${passLines} passing entries, summary reports pass=${summary.pass}`,
      };
    }
    if (notOkLines !== expectedNotOk) {
      return {
        ok: false,
        format: 'tap',
        formatError: `Incomplete TAP log: parsed ${notOkLines} failing/cancelled entries, summary reports fail+cancelled=${expectedNotOk}`,
      };
    }
    if (skippedLines !== summary.skipped) {
      return {
        ok: false,
        format: 'tap',
        formatError: `Incomplete TAP log: parsed ${skippedLines} skipped entries, summary reports skipped=${summary.skipped}`,
      };
    }
    if (todoLines !== todoCount) {
      return {
        ok: false,
        format: 'tap',
        formatError: `Incomplete TAP log: parsed ${todoLines} todo entries, summary reports todo=${todoCount}`,
      };
    }
    if (Number.isSafeInteger(summary.suites) && suiteLines !== summary.suites) {
      return {
        ok: false,
        format: 'tap',
        formatError: `Incomplete TAP log: parsed ${suiteLines} suite entries, summary reports suites=${summary.suites}`,
      };
    }
    return {
      ok: true,
      format: 'tap',
      testsCount: summary.tests,
      suitesCount: summary.suites || 0,
      passCount: summary.pass,
      failCount: summary.fail,
      cancelledCount: summary.cancelled,
      skippedCount: summary.skipped,
      todoCount,
      failed,
      skipped,
    };
  }

  if (hasSpecSummary) {
    const summary = {};
    const leafFailed = new Set();
    const parentFailedWithFailedChild = new Set();
    const diagnosticFailed = new Set();
    const skipped = new Set();
    const parentStack = [];
    let passLines = 0;
    let failLines = 0;
    let leafFailLines = 0;
    let skipLines = 0;
    let todoLines = 0;
    let diagFailLines = 0;
    let inFooter = false;
    let inFailingSection = false;

    const markAncestorsFailed = (indentLen) => {
      for (let i = parentStack.length - 1; i >= 0; i--) {
        if (parentStack[i].indent < indentLen) {
          parentStack[i].hasFailedChild = true;
        }
      }
    };

    const popMatchingParent = (indentLen, rawName) => {
      const trimmed = rawName.trim();
      for (let i = parentStack.length - 1; i >= 0; i--) {
        if (parentStack[i].indent === indentLen && parentStack[i].name === trimmed) {
          const [matched] = parentStack.splice(i, 1);
          return matched;
        }
      }
      return null;
    };

    for (const raw of lines) {
      const s = raw.match(/^ℹ (tests|suites|pass|fail|cancelled|skipped|todo) (\d+)$/);
      if (s) {
        if (s[1] === 'tests') inFooter = true;
        summary[s[1]] = Number(s[2]);
        continue;
      }
      if (/^✖ failing tests:$/.test(raw)) {
        inFooter = true;
        inFailingSection = true;
        continue;
      }
      if (inFooter) {
        if (inFailingSection) {
          const diagFail = raw.match(/^\s*✖ (.+?)(?: \(\d+(?:\.\d+)?ms\))?$/);
          if (diagFail) {
            diagFailLines++;
            diagnosticFailed.add(normalizeTestName(diagFail[1]));
          }
        }
        continue;
      }

      const parentHeader = raw.match(/^(\s*)▶ (.+)$/);
      if (parentHeader) {
        parentStack.push({
          indent: parentHeader[1].length,
          name: parentHeader[2].trim(),
          hasFailedChild: false,
        });
        continue;
      }

      const passMatch = raw.match(/^(\s*)✔ (.+?) \(\d+(?:\.\d+)?ms\)(?: # (TODO|SKIP)\b.*)?$/);
      if (passMatch) {
        const directive = passMatch[3] || '';
        popMatchingParent(passMatch[1].length, passMatch[2]);
        if (directive === 'TODO') {
          todoLines++;
        } else if (directive === 'SKIP') {
          skipLines++;
          skipped.add(normalizeTestName(passMatch[2]));
        } else {
          passLines++;
        }
        continue;
      }

      const failMatch = raw.match(/^(\s*)✖ (.+?)(?: \(\d+(?:\.\d+)?ms\))?(?: # (TODO|SKIP)\b.*)?$/);
      if (failMatch) {
        const indentLen = failMatch[1].length;
        const directive = failMatch[3] || '';
        const closedParent = popMatchingParent(indentLen, failMatch[2]);
        if (directive === 'TODO') {
          todoLines++;
        } else if (directive === 'SKIP') {
          skipLines++;
          skipped.add(normalizeTestName(failMatch[2]));
        } else {
          failLines++;
          markAncestorsFailed(indentLen);
          const normalized = normalizeTestName(failMatch[2]);
          if (closedParent && closedParent.hasFailedChild) {
            parentFailedWithFailedChild.add(normalized);
          } else {
            // Leaf failure OR direct suite failure with no failed child (e.g. after() hookFailed)
            leafFailLines++;
            leafFailed.add(normalized);
          }
        }
        continue;
      }

      const skipMatch = raw.match(/^(\s*)﹣ (.+?)(?: \(\d+(?:\.\d+)?ms\))?(?: # (SKIP|TODO)\b.*)?$/);
      if (skipMatch) {
        const directive = skipMatch[3] || 'SKIP';
        popMatchingParent(skipMatch[1].length, skipMatch[2]);
        if (directive === 'TODO') {
          todoLines++;
        } else {
          skipLines++;
          skipped.add(normalizeTestName(skipMatch[2]));
        }
      }
    }

    for (const k of ['tests', 'pass', 'fail', 'cancelled', 'skipped']) {
      if (!Number.isSafeInteger(summary[k])) {
        return {ok: false, format: 'spec', formatError: `Truncated spec log: missing ℹ ${k} summary`};
      }
    }
    const todoCount = summary.todo || 0;
    const suitesCount = summary.suites || 0;
    const accounted = summary.pass + summary.fail + summary.cancelled + summary.skipped + todoCount;
    if (summary.tests <= 0 || accounted !== summary.tests) {
      return {
        ok: false,
        format: 'spec',
        formatError: `Inconsistent spec summary: tests=${summary.tests}, sum=${accounted}`,
      };
    }
    const expectedFail = summary.fail + summary.cancelled;
    const extraPass = passLines - summary.pass;
    const extraFail = failLines - expectedFail;
    const extraSkip = skipLines - summary.skipped;
    const extraTodo = todoLines - todoCount;

    if (extraPass < 0) {
      return {
        ok: false,
        format: 'spec',
        formatError: `Incomplete spec log: parsed ${passLines} passing entries, summary reports pass=${summary.pass}`,
      };
    }
    if (extraFail < 0) {
      return {
        ok: false,
        format: 'spec',
        formatError: `Incomplete spec log: parsed ${failLines} failing/cancelled entries, summary reports fail+cancelled=${expectedFail}`,
      };
    }
    if (extraSkip < 0) {
      return {
        ok: false,
        format: 'spec',
        formatError: `Incomplete spec log: parsed ${skipLines} skipped entries, summary reports skipped=${summary.skipped}`,
      };
    }
    if (extraTodo < 0) {
      return {
        ok: false,
        format: 'spec',
        formatError: `Incomplete spec log: parsed ${todoLines} todo entries, summary reports todo=${todoCount}`,
      };
    }
    if (extraPass + extraFail + extraSkip + extraTodo !== suitesCount) {
      return {
        ok: false,
        format: 'spec',
        formatError: `Incomplete spec log: outcome lines (${passLines + failLines + skipLines + todoLines}) do not match tests+suites (${summary.tests + suitesCount})`,
      };
    }
    // If the `✖ failing tests:` diagnostic header appeared, it MUST contain at least
    // one failure entry and at least all leaf/direct-suite failures (Node omits
    // `subtestsFailed` parent roll-ups from `✖ failing tests:`).
    const minDiagEntries = Math.max(1, leafFailLines);
    if (inFailingSection && diagFailLines < minDiagEntries) {
      return {
        ok: false,
        format: 'spec',
        formatError: `Truncated spec log: ✖ failing tests: section reported ${diagFailLines} entries (expected at least ${minDiagEntries})`,
      };
    }

    const failed = new Set(leafFailed);
    for (const name of parentFailedWithFailedChild) {
      if (!inFailingSection || suitesCount === 0 || diagnosticFailed.has(name)) {
        failed.add(name);
      }
    }
    const ambiguousSkippedSuites = extraSkip > 0 && summary.skipped > 0;
    const effectiveSkipped = summary.skipped === 0 ? new Set() : skipped;

    return {
      ok: true,
      format: 'spec',
      testsCount: summary.tests,
      suitesCount,
      passCount: summary.pass,
      failCount: summary.fail,
      cancelledCount: summary.cancelled,
      skippedCount: summary.skipped,
      todoCount,
      ambiguousSkippedSuites,
      failed,
      skipped: effectiveSkipped,
    };
  }

  return {
    ok: false,
    format: 'unknown',
    formatError: 'Unsupported or truncated test log (expected complete Node spec or TAP output)',
  };
}

export function evaluateBaselineLog(
  logText,
  registry = JSON.parse(fs.readFileSync(registryPath, 'utf8')),
  options = {},
) {
  const parsed = parseNodeTestLog(logText);
  if (!parsed.ok) {
    return {
      ok: false,
      format: parsed.format,
      formatError: parsed.formatError,
    };
  }

  let effective = parsed;
  let formatLabel = parsed.format;

  if (options.tapLogText !== undefined) {
    const tapParsed = parseNodeTestLog(options.tapLogText);
    if (!tapParsed.ok || tapParsed.format !== 'tap') {
      return {
        ok: false,
        format: `${parsed.format}+tap`,
        formatError: tapParsed.formatError || 'Companion --tap log is not valid TAP output',
      };
    }
    const keys = ['testsCount', 'suitesCount', 'passCount', 'failCount', 'cancelledCount', 'skippedCount', 'todoCount'];
    for (const k of keys) {
      if (parsed[k] !== tapParsed[k]) {
        return {
          ok: false,
          format: `${parsed.format}+tap`,
          formatError: `Mismatched spec and companion TAP summaries on ${k}: spec=${parsed[k]}, tap=${tapParsed[k]}`,
        };
      }
    }
    effective = tapParsed;
    formatLabel = parsed.format === 'spec' ? 'spec+tap' : 'tap';
  } else if (parsed.format === 'spec' && parsed.ambiguousSkippedSuites) {
    return {
      ok: false,
      format: 'spec',
      formatError:
        'Ambiguous spec log: skipped suites (describe.skip) and skipped tests share identical spec output; pass a TAP log or pair with --tap <tap-log-path>',
    };
  }

  const knownFailed = new Set(registry.knownHistoricalFailuresNormalized || []);
  const knownSkipped = new Set(registry.knownSkippedNormalized || []);
  const knownCancelledCount = Number.isSafeInteger(registry.knownCancelledCount) ? registry.knownCancelledCount : 0;

  const newRegressions = [...effective.failed].filter((name) => !knownFailed.has(name)).sort();
  const newSkips = [...effective.skipped].filter((name) => !knownSkipped.has(name)).sort();
  const newlyFixed = [...knownFailed].filter((name) => !effective.failed.has(name)).sort();
  const cancelledIncrease = Math.max(0, effective.cancelledCount - knownCancelledCount);

  return {
    ok: newRegressions.length === 0 && newSkips.length === 0 && cancelledIncrease === 0,
    format: formatLabel,
    mandatoryMatrix: registry.mandatoryMatrix,
    testsCount: effective.testsCount,
    passCount: effective.passCount,
    failCount: effective.failCount,
    cancelledCount: effective.cancelledCount,
    skippedCount: effective.skippedCount,
    uniqueFailedNormalized: effective.failed.size,
    knownBaselineCount: knownFailed.size,
    newRegressionsCount: newRegressions.length,
    newRegressions,
    newSkipsCount: newSkips.length,
    newSkips,
    cancelledIncrease,
    newlyFixedCount: newlyFixed.length,
  };
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  let logPath = '';
  let tapPath = '';
  for (let i = 2; i < process.argv.length; i++) {
    const arg = process.argv[i];
    if (arg === '--tap') {
      tapPath = process.argv[++i] || '';
      if (!tapPath) {
        console.error('Missing path after --tap');
        process.exit(2);
      }
    } else if (!logPath) {
      logPath = arg;
    } else {
      console.error('Unexpected argument:', arg);
      process.exit(2);
    }
  }
  if (!logPath) {
    console.error('Usage: node tests/helpers/check-test-baseline.mjs <npm-test-log-path> [--tap <tap-log-path>]');
    process.exit(2);
  }
  const logText = fs.readFileSync(logPath, 'utf8');
  const options = tapPath ? {tapLogText: fs.readFileSync(tapPath, 'utf8')} : {};
  const result = evaluateBaselineLog(logText, undefined, options);
  console.log(JSON.stringify(result, null, 2));
  if (!result.ok) process.exit(1);
}
