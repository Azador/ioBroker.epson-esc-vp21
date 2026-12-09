// ioBroker eslint template configuration file for js adapters
import config from '@iobroker/eslint-config';
import globals from 'globals';

export default [
    ...config,
    {
        // specify files to exclude from linting here
        ignores: ['.dev-server/', '.vscode/', '*.config.mjs', 'admin/words.js', 'admin/admin.d.ts', '**/adapter-config.d.ts'],
    },
    {
        // Plain JavaScript: the JSDoc types (@type, casts, {any}) are what `npm run check` type-checks,
        // so they must not be treated as redundant TypeScript leftovers (autofix would delete them).
        files: ['**/*.js'],
        rules: {
            'jsdoc/check-tag-names': ['warn', { typed: false }],
            'jsdoc/reject-any-type': 'off',
        },
    },
    {
        // tests run with mocha
        files: ['*.test.js', 'test/**/*.js'],
        languageOptions: {
            globals: {
                ...globals.mocha,
            },
        },
    },
];
