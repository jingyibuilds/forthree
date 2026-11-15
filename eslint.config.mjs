import { defineConfig, globalIgnores } from "eslint/config";
import nextVitals from "eslint-config-next/core-web-vitals";
import nextTs from "eslint-config-next/typescript";

const eslintConfig = defineConfig([
  ...nextVitals,
  ...nextTs,
  // Override default ignores of eslint-config-next.
  globalIgnores([
    // Default ignores of eslint-config-next:
    ".next/**",
    // Every other build this repo makes: the checks' own (next.config.ts) and
    // the web trial's dev server (npm run dev:web). A build is output, and
    // linting Next's own chunks reports hundreds of errors in code nobody
    // here wrote.
    ".next-*/**",
    "out/**",
    "build/**",
    "next-env.d.ts",
    "legacy/**",
    // scripts/setup-python.sh installs the course Python here, and pyright
    // ships bundled JavaScript that is not ours to lint.
    ".venv/**",
    "study/**",
    // A session started from this one gets its own git worktree under
    // .claude/worktrees/. It is a second checkout of this repository, with
    // its own builds; linting it reports another copy of every file plus
    // Next's generated types, and it is not this checkout's code to fix.
    ".claude/**",
  ]),
]);

export default eslintConfig;
