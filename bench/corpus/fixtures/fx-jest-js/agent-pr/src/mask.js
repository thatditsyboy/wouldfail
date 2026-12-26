'use strict';

function maskEmail(email) {
  const at = email.indexOf('@'); // @gt:WEAK:mocked
  if (at <= 1) return '***' + email.slice(at); // @gt:WEAK:mocked
  return email[0] + '***' + email.slice(at); // @gt:WEAK:mocked
}

module.exports = { maskEmail };
