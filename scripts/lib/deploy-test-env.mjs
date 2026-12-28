// The tests that run deploy.sh, its libraries or deploy-checks.sh as a fixture (task 2717). deploy-checks.sh runs
// test:deploy from inside a real deploy, whose environment carries DEPLOY_DETACHED, DEPLOY_RC_FILE, DEPLOY_PID_FILE,
// DEPLOY_LEASE, DSTATE and the rest. A fixture that inherits them behaves as a second run of the real deploy (no new
// scope, the real lease), and the checks fail only inside a deploy. Imported first, before anything spawns: it drops
// them from process.env, so `...process.env` and a spawn with no env both hand the fixture a clean one.
export const DEPLOY_ENV = /^(DEPLOY_.*|DSTATE|NPM_CI|FLUTTER)$/;
for (const k of Object.keys(process.env)) if (DEPLOY_ENV.test(k)) delete process.env[k];
