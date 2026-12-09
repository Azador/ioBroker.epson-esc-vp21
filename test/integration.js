const path = require('node:path');
const { tests } = require('@iobroker/testing');

// Run integration tests - See https://github.com/ioBroker/testing for a detailed explanation and further options
tests.integration(path.join(__dirname, '..'), {
    // Test against the current stable js-controller instead of the default "dev" version
    // (prereleases of js-controller 8 break the test setup, see iobroker-data/iobroker.json ENOENT)
    controllerVersion: 'latest',
});
