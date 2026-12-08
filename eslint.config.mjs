// Dev-only lint for the runtime templates (templates/app.js, sw.js).
// NOT part of the build pipeline: maps build with pure Python and no
// JS toolchain. This exists because the templates ship with no build
// step, so a runtime ReferenceError (a refactor dropping a helper
// another code path still calls) parses fine, ships silently, and
// kills the app at boot. `no-undef` catches that class statically.
// The few rules beside it are the same kind: each names code that is
// wrong whenever it appears (a duplicate key, an unreachable line, a
// same-scope read of a `let` above its declaration, which throws).
// All of them were silent on the templates when they were turned on.
// Style rules stay off so a large plain-JS file doesn't drown in
// opinions.
//
// scripts/tests/test_eslint.py runs this via pytest when Node and
// the installed eslint are available, and skips cleanly otherwise,
// so Python-only contributors are unaffected.
import globals from "globals";

// app.js runs on the page and sw.js in a service worker, so each gets
// only its own scope's globals: `document` in sw.js, or `skipWaiting`
// in app.js, is a ReferenceError at runtime and must fail the lint.
const shared = {
    // Plain <script>-loaded files, not ES modules.
    ecmaVersion: 2022,
    sourceType: "script",
};

// app.js carries a few inline eslint-disable directives for rules this
// minimal config doesn't enable (e.g. the force-reflow
// `overlay.offsetHeight;` expression). They document intent and would
// matter under a broader rule set, so don't warn about them being
// unused here.
const linterOptions = { reportUnusedDisableDirectives: "off" };

const rules = {
    "no-undef": "error",
    // Same scope only (`variables: false`): a function reading a
    // top-level `let` declared further down is the file's normal shape
    // and runs after the script has finished evaluating. Whether one is
    // CALLED too early is a runtime question this cannot answer; the
    // boot smoke test covers the boot path.
    "no-use-before-define": ["error", { functions: false, classes: false, variables: false }],
    "no-redeclare": "error",
    "no-dupe-keys": "error",
    "no-dupe-else-if": "error",
    "no-unreachable": "error",
    "no-constant-binary-expression": "error",
    "no-self-assign": "error",
    "no-unsafe-optional-chaining": "error",
    "no-cond-assign": "error",
    "no-fallthrough": "error",
    "valid-typeof": "error",
};

export default [
    {
        files: ["templates/app.js"],
        languageOptions: {
            ...shared,
            globals: {
                ...globals.browser,
                // Injected at build time, absent from the template. The
                // vendor globals (maplibregl, pmtiles, basemaps) are
                // declared by the /* global */ comment at the top of
                // app.js instead.
                CONFIG: "readonly",
            },
        },
        linterOptions,
        rules,
    },
    {
        files: ["templates/sw.js"],
        languageOptions: {
            ...shared,
            globals: {
                ...globals.serviceworker,
                // Injected at the /*__SW_CONFIG__*/ placeholder.
                SW_CONFIG: "readonly",
            },
        },
        linterOptions,
        rules,
    },
];
