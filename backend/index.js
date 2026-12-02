const app = require('./src/app');
const { validateSecurityConfig, isServerlessRuntime } = require('./src/config/security');

if (isServerlessRuntime()) {
  validateSecurityConfig();
}

module.exports = app;
