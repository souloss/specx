<script setup lang="ts">
const props = defineProps<{ modelValue: string; label: string; format?: "json" | "yaml"; compact?: boolean; rows?: number }>();
const emit = defineEmits<{ "update:modelValue": [value: string]; "update:format": [format: "json" | "yaml"] }>();

function onInput(event: Event) {
  emit("update:modelValue", (event.target as HTMLTextAreaElement).value);
}
</script>

<template>
  <label class="flex h-full min-h-0 flex-col gap-2">
    <span class="text-xs font-medium text-muted-foreground">{{ label }}</span>
    <textarea
      :value="props.modelValue"
      :aria-label="props.label"
      :rows="props.rows ?? 12"
      name="content"
      autocomplete="off"
      spellcheck="false"
      class="min-h-0 w-full flex-1 resize-none rounded-md border border-border bg-muted/10 p-4 font-mono text-sm leading-relaxed outline-none focus:border-ring focus:ring-2 focus:ring-ring/20"
      @input="onInput"
    />
  </label>
</template>
