const scriptPatternCache = new Map<string, RegExp>();

declare const require: {
  main?: unknown;
};

export function isCliInvocation(currentModule: unknown, scriptBaseName: string): boolean {
  if (typeof process === 'undefined' || !Array.isArray(process.argv)) {
    return false;
  }

  if (
    typeof require !== 'undefined' &&
    typeof require.main !== 'undefined' &&
    require.main === currentModule
  ) {
    return true;
  }

  const scriptPath = process.argv[1];
  if (!scriptPath) {
    return false;
  }

  const pattern = scriptPatternCache.get(scriptBaseName) || buildPattern(scriptBaseName);
  return pattern.test(scriptPath);
}

function buildPattern(scriptBaseName: string): RegExp {
  const escaped = escapeRegExp(scriptBaseName);
  const pattern = new RegExp(`${escaped}(\\.([cm]?js|ts))?$`);
  scriptPatternCache.set(scriptBaseName, pattern);
  return pattern;
}

const regExpEscape = /[.*+?^${}()|[\]\\]/g;
function escapeRegExp(value: string): string {
  return value.replace(regExpEscape, '\\$&');
}
