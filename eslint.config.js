// Lint for mistakes, not style: syntax errors, undefined names, unused code. Run with `npm run lint`.
import js from '@eslint/js';
import globals from 'globals';

const rules = {
  ...js.configs.recommended.rules,
  'no-empty': ['error', { allowEmptyCatch: true }],
  'no-unused-vars': ['warn', { argsIgnorePattern: '^_', caughtErrors: 'none', ignoreRestSiblings: true }], // `const { omit, ...rest } = o` is how a key is dropped
  'no-irregular-whitespace': ['error', { skipRegExps: true }], // BOM and zero-width matches are deliberate
  'no-control-regex': 'off', // the sanitizers match control characters on purpose
  'no-useless-escape': 'warn',
};

export default [
  { ignores: ['node_modules/', 'data/', 'desktop/', 'public/map/', 'public/vendor/'] },
  { files: ['server/**/*.js', 'scripts/**/*.mjs', 'test/**/*.{js,mjs}', 'eslint.config.js'], languageOptions: { ecmaVersion: 'latest', sourceType: 'module', globals: globals.node }, rules },
  { files: ['public/**/*.js'], languageOptions: { ecmaVersion: 'latest', sourceType: 'script', globals: { ...globals.browser, L: 'readonly' } }, rules },
  { files: ['public/sw.js'], languageOptions: { globals: globals.serviceworker } },
];
