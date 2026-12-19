<script setup lang="ts">
/**
 * 隐私声明。
 */
import { t } from "../i18n/zh-CN";
import Icon from "../primitives/Icon.vue";
</script>

<template>
  <p class="privacy-notice" role="note">
    <span class="privacy-notice__icon" aria-hidden="true"><Icon name="lock" :size="14" /></span>
    <span>{{ t("import.privacy") }}</span>
  </p>
</template>
