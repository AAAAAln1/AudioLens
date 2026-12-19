<script setup lang="ts">
/**
 * 下拉菜单：按钮触发器 + listbox 列表。
 *
 * 列表 Teleport 到 body 并按触发器位置定位，避免被面板的 overflow 裁剪；
 * 键盘在触发器上用 aria-activedescendant 移动活动项。
 */
import { computed, nextTick, onBeforeUnmount, ref, useId } from "vue";
import Icon, { type IconName } from "./Icon.vue";

/** 菜单选项。 */
export type PopoverMenuOption = {
  /** 选项值。 */
  value: string;
  /** 选项文案。 */
  label: string;
  /** 说明文字；存在时选项为两行 40px。 */
  description?: string;
  /** 选项前置图标。 */
  icon?: IconName;
  /** 禁用项不可选。 */
  disabled?: boolean;
};

const props = defineProps<{
  /** 当前值。 */
  modelValue: string;
  /** 选项列表。 */
  options: readonly PopoverMenuOption[];
  /** 触发器与列表的可访问名。 */
  ariaLabel: string;
  /** 无匹配项时显示的占位文案。 */
  placeholder?: string;
}>();

const emit = defineEmits<{
  "update:modelValue": [value: string];
  commit: [];
}>();

/** 列表与触发器之间的间距。 */
const LIST_GAP_PX = 2;

const baseId = useId();
const listId = `${baseId}-list`;
const rootRef = ref<HTMLElement | null>(null);
const triggerRef = ref<HTMLButtonElement | null>(null);
const listRef = ref<HTMLUListElement | null>(null);
const isOpen = ref(false);
const activeIndex = ref(-1);
const listStyle = ref<{ left: string; top: string }>({ left: "0px", top: "0px" });

const selectedOption = computed<PopoverMenuOption | undefined>(() =>
  props.options.find((option) => option.value === props.modelValue),
);

const triggerLabel = computed<string>(() => selectedOption.value?.label ?? props.placeholder ?? props.ariaLabel);

const enabledIndices = computed<readonly number[]>(() =>
  props.options.flatMap((option, index) => (option.disabled === true ? [] : [index])),
);

const activeOptionId = computed<string | null>(() => {
  const index = activeIndex.value;
  return props.options[index] === undefined ? null : optionId(index);
});

const triggerAria = computed<Record<string, string>>(() => {
  if (!isOpen.value) {
    return {};
  }
  const active = activeOptionId.value;
  return { "aria-controls": listId, ...(active === null ? {} : { "aria-activedescendant": active }) };
});

/**
 * 选项 id。
 *
 * @param index 下标
 * @returns 元素 id
 */
function optionId(index: number): string {
  return `${baseId}-option-${index}`;
}

/**
 * 选项状态类名。
 *
 * @param option 选项
 * @param index 下标
 * @returns 类名表
 */
function optionClasses(option: PopoverMenuOption, index: number): Record<string, boolean> {
  return {
    "al-popover-menu__option--active": index === activeIndex.value,
    "al-popover-menu__option--selected": option.value === props.modelValue,
    "al-popover-menu__option--disabled": option.disabled === true,
    "al-popover-menu__option--two-line": option.description !== undefined,
  };
}

/**
 * 选项无障碍属性：只输出有值的键，避免把 undefined 绑定到属性上。
 *
 * @param option 选项
 * @returns 属性表
 */
function optionAria(option: PopoverMenuOption): Record<string, string> {
  return {
    "aria-selected": option.value === props.modelValue ? "true" : "false",
    ...(option.disabled === true ? { "aria-disabled": "true" } : {}),
  };
}

/**
 * 打开菜单：活动项定位到当前选中项（否则首个可用项），随后计算列表位置。
 */
function open(): void {
  if (isOpen.value) {
    return;
  }
  isOpen.value = true;
  const selectedIndex = props.options.findIndex(
    (option) => option.value === props.modelValue && option.disabled !== true,
  );
  activeIndex.value = selectedIndex >= 0 ? selectedIndex : (enabledIndices.value[0] ?? -1);
  document.addEventListener("click", onDocumentClick);
  void nextTick(() => {
    updateListPosition();
    scrollActiveIntoView();
  });
}

/**
 * 关闭菜单。
 *
 * @param restoreFocus 是否把焦点还给触发器
 */
function close(restoreFocus: boolean): void {
  if (!isOpen.value) {
    return;
  }
  isOpen.value = false;
  activeIndex.value = -1;
  document.removeEventListener("click", onDocumentClick);
  if (restoreFocus) {
    triggerRef.value?.focus();
  }
}

/**
 * 点击触发器：展开 / 收起。
 */
function toggle(): void {
  if (isOpen.value) {
    close(true);
  } else {
    open();
  }
}

/**
 * 选中选项：发出 update:modelValue 与 commit，关闭菜单并把焦点还给触发器。
 *
 * @param option 选项
 */
function select(option: PopoverMenuOption): void {
  if (option.disabled === true) {
    return;
  }
  emit("update:modelValue", option.value);
  emit("commit");
  close(true);
}

/**
 * 选中当前活动项。
 */
function selectActive(): void {
  const option = props.options[activeIndex.value];
  if (option !== undefined) {
    select(option);
  }
}

/**
 * 把活动项移到下一个 / 上一个可用选项（跳过禁用项，首尾循环）。
 *
 * @param delta 方向：1 为下一个，-1 为上一个
 */
function moveActive(delta: 1 | -1): void {
  const enabled = enabledIndices.value;
  if (enabled.length === 0) {
    activeIndex.value = -1;
    return;
  }
  const current = enabled.indexOf(activeIndex.value);
  const next =
    current === -1 ? (delta === 1 ? 0 : enabled.length - 1) : (current + delta + enabled.length) % enabled.length;
  activeIndex.value = enabled[next] ?? -1;
  void nextTick(scrollActiveIntoView);
}

/**
 * 首字母定位：只处理单个拉丁字符，从当前活动项之后开始查找并跳过禁用项。
 *
 * @param event 键盘事件
 */
function typeAhead(event: KeyboardEvent): void {
  if (event.ctrlKey || event.metaKey || event.altKey || !/^[a-zA-Z0-9]$/.test(event.key)) {
    return;
  }
  const enabled = enabledIndices.value;
  const start = enabled.indexOf(activeIndex.value);
  for (let offset = 1; offset <= enabled.length; offset += 1) {
    const index = enabled[(start + offset) % enabled.length];
    if (index === undefined) {
      continue;
    }
    const option = props.options[index];
    if (option !== undefined && option.label.toLowerCase().startsWith(event.key.toLowerCase())) {
      activeIndex.value = index;
      void nextTick(scrollActiveIntoView);
      return;
    }
  }
}

/**
 * 指针悬停时把活动项移到该选项。
 *
 * @param index 下标
 */
function setActive(index: number): void {
  const option = props.options[index];
  if (option !== undefined && option.disabled !== true) {
    activeIndex.value = index;
  }
}

/**
 * 触发器键盘操作：打开、上下移动活动项、Enter 选中、Esc 关闭并归还焦点。
 *
 * @param event 键盘事件
 */
function onTriggerKeydown(event: KeyboardEvent): void {
  if (!isOpen.value) {
    if (event.key === "Enter" || event.key === " " || event.key === "ArrowDown") {
      event.preventDefault();
      open();
    }
    return;
  }
  switch (event.key) {
    case "ArrowDown":
      event.preventDefault();
      moveActive(1);
      break;
    case "ArrowUp":
      event.preventDefault();
      moveActive(-1);
      break;
    case "Enter":
    case " ":
      event.preventDefault();
      selectActive();
      break;
    case "Escape":
      close(true);
      break;
    default:
      typeAhead(event);
  }
}

/**
 * 点击触发器与列表之外的区域时关闭菜单。
 *
 * @param event 鼠标事件
 */
function onDocumentClick(event: MouseEvent): void {
  const target = event.target;
  if (!(target instanceof Node)) {
    return;
  }
  if (rootRef.value?.contains(target) === true || listRef.value?.contains(target) === true) {
    return;
  }
  close(false);
}

/**
 * 计算列表位置：紧贴触发器下方、左对齐，并夹在视口内。
 */
function updateListPosition(): void {
  const trigger = triggerRef.value;
  const list = listRef.value;
  if (!trigger || !list) {
    return;
  }
  const rect = trigger.getBoundingClientRect();
  const listRect = list.getBoundingClientRect();
  const maxTop = Math.max(0, window.innerHeight - listRect.height);
  const maxLeft = Math.max(0, window.innerWidth - listRect.width);
  listStyle.value = {
    left: `${Math.min(Math.max(0, rect.left), maxLeft)}px`,
    top: `${Math.min(Math.max(0, rect.bottom + LIST_GAP_PX), maxTop)}px`,
  };
}

/**
 * 让活动项滚入列表可视区。
 */
function scrollActiveIntoView(): void {
  const option = listRef.value?.children[activeIndex.value];
  if (option instanceof HTMLElement) {
    option.scrollIntoView?.({ block: "nearest" });
  }
}

onBeforeUnmount(() => {
  document.removeEventListener("click", onDocumentClick);
});
</script>

<template>
  <div ref="rootRef" class="al-popover-menu">
    <button
      ref="triggerRef"
      type="button"
      role="combobox"
      class="al-popover-menu__trigger"
      :aria-label="props.ariaLabel"
      aria-haspopup="listbox"
      :aria-expanded="isOpen"
      v-bind="triggerAria"
      @click="toggle"
      @keydown="onTriggerKeydown"
    >
      <span class="al-popover-menu__value">{{ triggerLabel }}</span>
      <Icon class="al-popover-menu__chevron" name="chevron-down" :size="14" />
    </button>
    <Teleport to="body">
      <ul
        v-if="isOpen"
        :id="listId"
        ref="listRef"
        class="al-popover-menu__list"
        role="listbox"
        :aria-label="props.ariaLabel"
        :style="listStyle"
        @mousedown.prevent
      >
        <li
          v-for="(option, index) in props.options"
          :id="optionId(index)"
          :key="option.value"
          class="al-popover-menu__option"
          :class="optionClasses(option, index)"
          role="option"
          v-bind="optionAria(option)"
          @click="select(option)"
          @mouseenter="setActive(index)"
        >
          <Icon v-if="option.icon" class="al-popover-menu__icon" :name="option.icon" :size="14" />
          <span class="al-popover-menu__text">
            <span class="al-popover-menu__label">{{ option.label }}</span>
            <span v-if="option.description !== undefined" class="al-popover-menu__description">
              {{ option.description }}
            </span>
          </span>
          <Icon v-if="option.value === props.modelValue" class="al-popover-menu__check" name="check" :size="14" />
        </li>
      </ul>
    </Teleport>
  </div>
</template>
