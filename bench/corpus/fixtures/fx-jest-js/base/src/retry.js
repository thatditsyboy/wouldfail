'use strict';

function shouldRetry(status, attempt, maxAttempts) {
  if (attempt >= maxAttempts) return false;
  return status >= 500;
}

module.exports = { shouldRetry };
