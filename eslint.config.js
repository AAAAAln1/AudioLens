import vue from "eslint-plugin-vue";
import tseslint from "typescript-eslint";

/**
 * ESLint 扁平面配置。
 * 禁止 any / @ts-ignore / @ts-expect-error / eslint-disable；
 * console 仅允许出现在 src/core/log.ts。
 */
export default [
  {
    ignores: [
      "node_modules/",
      "dist/",
      "dist-product/",
      "artifacts/",
      "native/target/",
      "native/desktop/target/",
      "native/desktop/gen/",
      "release-inputs/",
      "release/live/",
      "web-preview/",
      "coverage/",
      "docs/params-schema.json",
      "package-lock.json",
    ],
  },
  ...tseslint.configs.recommended,
  ...vue.configs["flat/recommended"],
  {
    files: ["**/*.vue"],
    languageOptions: {
      parserOptions: {
        parser: tseslint.parser,
        extraFileExtensions: [".vue"],
      },
    },
    rules: {
      // 排版由 Prettier 统一负责；关闭与其冲突的 Vue 风格规则，保留正确性规则。
      "vue/max-attributes-per-line": "off",
      "vue/singleline-html-element-content-newline": "off",
      "vue/html-self-closing": "off",
      "vue/html-closing-bracket-newline": "off",
      "vue/html-indent": "off",
    },
  },
  {
    linterOptions: {
      reportUnusedDisableDirectives: "error",
    },
    rules: {
      "@typescript-eslint/no-explicit-any": "error",
      "@typescript-eslint/ban-ts-comment": "error",
      "vue/multi-word-component-names": "off",
      "vue/require-default-prop": "off",
      "vue/no-v-html": "error",
      "no-console": "error",
      eqeqeq: ["error", "always"],
      "prefer-const": "error",
    },
  },
  {
    files: ["src/core/log.ts"],
    rules: {
      "no-console": "off",
    },
  },
  {
    files: ["**/*.test.ts", "**/*.spec.ts", "scripts/**/*.ts", "scripts/**/*.mjs"],
    rules: {
      "@typescript-eslint/no-non-null-assertion": "off",
    },
  },
];
