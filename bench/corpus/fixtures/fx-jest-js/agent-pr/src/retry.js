'use strict';

function shouldRetry(status, attempt, maxAttempts) {
  if (attempt >= maxAttempts) return false;
  if (status === 429) return true; // @gt:WEAK:branch-unasserted
  return status >= 500;
}

module.exports = { shouldRetry };
