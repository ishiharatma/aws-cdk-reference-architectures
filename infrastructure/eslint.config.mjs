import pluginJs from "@eslint/js";
import prettierConfig from "eslint-config-prettier";
import unusedImportPlugin from "eslint-plugin-unused-imports";
import eslintCdkPlugin from "eslint-plugin-awscdk";
import tseslint from "typescript-eslint";
import jsdoc from "eslint-plugin-jsdoc";

export default tseslint.config(
  {
    files: ["**/*.ts"],
  },
  {
    ignores: [
      "**/node_modules/**/*",
      "**/cdk.out/**/*",
      "**/*.js",
      "**/*.d.ts",
      "eslint.config.mjs",
      // Plain ESM scripts and container-image sources (not compiled by any tsconfig)
      "**/*.mjs",
      // Temporary / test output directories (gitignored)
      "**/.tmp/**/*",
      "**/.cdk-test-out/**/*",
    ],
  },
  {
    languageOptions: {
      sourceType: "script",
      parserOptions: {
        projectService: true,
      }
    },
  },
  pluginJs.configs.recommended,
  ...tseslint.configs.strict,
  ...tseslint.configs.stylistic,
  {
    plugins: {
      "unused-imports": unusedImportPlugin,
      awscdk: eslintCdkPlugin,
      jsdoc: jsdoc,
    },
    rules: {
      "@typescript-eslint/no-unused-vars": "off", // Disable typescript-eslint to prevent duplicate errors
      "unused-imports/no-unused-imports": "error",
      "unused-imports/no-unused-vars": [
        "error",
        {
          vars: "all",
          varsIgnorePattern: "^_",
          args: "after-used",
          argsIgnorePattern: "^_",
        },
      ],
      ...eslintCdkPlugin.configs.recommended.rules,
      "awscdk/no-variable-construct-id": "off",
      // JSDoc required for public exports
      "jsdoc/require-jsdoc": [
        "warn",
        {
          require: {
            FunctionDeclaration: true,
            MethodDefinition: true,
            ClassDeclaration: true,
            ArrowFunctionExpression: false,
            FunctionExpression: false,
          },
          contexts: [
            "TSInterfaceDeclaration",
            "TSTypeAliasDeclaration",
            "TSEnumDeclaration",
          ],
        },
      ],
      "jsdoc/require-description": "warn",
    },
  },
  prettierConfig // Formatting is done by Prettier, so formatting rules are disabled.
);
