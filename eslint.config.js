const js = require('@eslint/js');

module.exports = [
  js.configs.recommended,
  {
    ignores: [
      'node_modules/',
      'coverage/',
      'generated/',
      '.ci-results/',
      '.eslintcache',
      '*.md',
      'Expedition-GO-Frontend-main/',
      'Expedition-Go-Dashboard-main/',
      'FINAL-AUTH-SERVICE.js',
      'FRONTEND-API-CLIENT.js',
      'NEW_SUPPLIER_BOOKING_TEMPLATE.js',
      'auth-service-fixed.js',
    ],
  },
  {
    // .cjs is the same dialect; without it a CommonJS script lints as
    // no-undef on `process` and `console` because js.configs.recommended
    // supplies no Node globals.
    files: ['**/*.js', '**/*.cjs'],
    languageOptions: {
      ecmaVersion: 'latest',
      sourceType: 'commonjs',
      globals: {
        console: 'readonly',
        process: 'readonly',
        Buffer: 'readonly',
        __dirname: 'readonly',
        __filename: 'readonly',
        setTimeout: 'readonly',
        clearTimeout: 'readonly',
        setInterval: 'readonly',
        clearInterval: 'readonly',
        setImmediate: 'readonly',
        clearImmediate: 'readonly',
        require: 'readonly',
        module: 'readonly',
        exports: 'readonly',
        global: 'readonly',
        URL: 'readonly',
        URLSearchParams: 'readonly',
        TextEncoder: 'readonly',
        TextDecoder: 'readonly',
        fetch: 'readonly',
        Response: 'readonly',
        Request: 'readonly',
        FormData: 'readonly',
        Headers: 'readonly',
        AbortController: 'readonly',
        AbortSignal: 'readonly',
      },
    },
    rules: {
      'no-unused-vars': ['warn', { argsIgnorePattern: '^_|next' }],
      'no-console': 'off',
      'prefer-const': 'warn',
      'no-var': 'warn',
      'no-useless-catch': 'off',
      'no-case-declarations': 'off',
      'no-empty': 'warn',
      'no-redeclare': 'warn',
      'preserve-caught-error': 'off',
      'no-useless-assignment': 'off',
    },
  },
  {
    // Any __tests__ directory, not just the root one: jest's testMatch is
    // `**/__tests__/**/*.test.js`, so a test nested under e.g. scripts/ is a
    // real test too — without this it lints as no-undef on describe/it/expect.
    files: ['**/__tests__/**/*.js'],
    languageOptions: {
      globals: {
        describe: 'readonly',
        it: 'readonly',
        test: 'readonly',
        expect: 'readonly',
        beforeEach: 'readonly',
        afterEach: 'readonly',
        beforeAll: 'readonly',
        afterAll: 'readonly',
        jest: 'readonly',
      },
    },
  },
  {
    // These scrapers hand callbacks to page.evaluate(), which Puppeteer runs
    // inside the browser. The DOM globals below are used there, not in Node,
    // so without this override lint reports them as no-undef even though the
    // code is correct. Node globals from the **/*.js block still apply.
    files: [
      'scripts/scrape-restaurant-google-reviews-puppeteer.js',
      'scripts/scrape-restaurant-ta-reviews.js',
      'scripts/sync-restaurant-reviews-puppeteer.js',
    ],
    languageOptions: {
      globals: {
        document: 'readonly',
        window: 'readonly',
        navigator: 'readonly',
        location: 'readonly',
        getComputedStyle: 'readonly',
        HTMLElement: 'readonly',
        Element: 'readonly',
        Node: 'readonly',
        Event: 'readonly',
        CustomEvent: 'readonly',
        MutationObserver: 'readonly',
        requestAnimationFrame: 'readonly',
        cancelAnimationFrame: 'readonly',
        performance: 'readonly',
        localStorage: 'readonly',
        sessionStorage: 'readonly',
        XMLHttpRequest: 'readonly',
        DOMParser: 'readonly',
        Image: 'readonly',
      },
    },
  },
  {
    files: ['__tests__/performance/k6/**/*.js'],
    languageOptions: {
      sourceType: 'module',
      ecmaVersion: 'latest',
      globals: {
        __ENV: 'readonly',
        __ITER: 'readonly',
        __VU: 'readonly',
        __SCENARIOS: 'readonly',
        __TEARDOWN: 'readonly',
        data: 'readonly',
        group: 'readonly',
        check: 'readonly',
        sleep: 'readonly',
        fail: 'readonly',
      },
    },
  },
];
