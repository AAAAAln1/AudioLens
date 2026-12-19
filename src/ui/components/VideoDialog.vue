<script setup lang="ts">
import { computed, ref, watch } from "vue";
import type { VideoSession } from "../../app/video-session";
import Dialog from "../primitives/Dialog.vue";
import AppButton from "../primitives/AppButton.vue";
import PixelIcon from "../primitives/PixelIcon.vue";
import { t } from "../i18n/zh-CN";
import MuxApproval from "./MuxApproval.vue";
import VideoDelivery from "./VideoDelivery.vue";

const props = defineProps<{ video: VideoSession }>();
const { source, approval, outputName, complete, exporting, progress, error } = props.video;
const open = computed(() => !!(approval.value || exporting.value || complete.value || error.value));
const picture = computed(() => source.value?.probe.videoStreams[0]);
const status = ref<HTMLElement>();
watch([exporting, complete, error], () => status.value?.focus(), { flush: "post" });
</script>

<template>
  <Dialog
    :open="open"
    :title="t('video.title')"
    panel-class="session-dialog video-dialog"
    :close-on-backdrop="!exporting"
    @close="video.cancel"
  >
    <template v-if="source && picture">
      <div
        class="video-dialog__scene"
        :class="{ 'video-dialog__scene--running': exporting, 'video-dialog__scene--done': complete }"
      >
        <VideoDelivery :complete="complete" :exporting="exporting" />
        <div class="video-dialog__stage" lang="en">
          <PixelIcon name="flag" /> {{ complete ? "STAGE CLEAR" : exporting ? "EXPORTING" : "EXPORT" }}
        </div>
        <strong>
          {{ t(complete ? "video.done" : "video.saveAs") }}
          <span>{{ t("video.untouched") }}</span>
        </strong>
      </div>
      <div class="video-dialog__tracks" :class="{ 'video-dialog__tracks--poster': source.poster }">
        <div v-if="source.poster" class="video-dialog__print">
          <img :src="source.poster" :alt="t('video.poster')" />
        </div>
        <div>
          <b>{{ t("video.keep") }}</b> {{ picture.width }}×{{ picture.height }} · {{ picture.codec.toUpperCase() }}
        </div>
        <div>
          <b>{{ t("video.exportSound") }}</b> AAC · 48 kHz · {{ t("video.stereo") }}
        </div>
      </div>
      <div class="video-dialog__file">
        <span lang="en">MP4</span>
        <bdi>{{ outputName }}</bdi>
      </div>
      <MuxApproval
        v-if="approval"
        :key="approval"
        :token="approval"
        :multiple="source.probe.videoStreams.length > 1 || source.probe.audioStreams.length > 1"
        @approve="video.approve"
        @cancel="video.cancel"
      />
      <div v-else>
        <p ref="status" tabindex="-1" data-testid="mux-status" :role="error ? 'alert' : 'status'">
          {{ error || (complete ? t("video.success") : progress) }}
        </p>
        <div class="video-dialog__actions">
          <AppButton size="lg" :variant="complete ? 'primary' : 'secondary'" @click="video.cancel">
            {{ t(exporting ? "video.cancel" : complete ? "video.close" : "parameter.cancel") }}
          </AppButton>
          <AppButton v-if="error" size="lg" variant="primary" @click="video.request">{{ t("video.retry") }}</AppButton>
        </div>
      </div>
    </template>
  </Dialog>
</template>

<style scoped>
.video-dialog__tracks--poster {
  grid-template-columns: 1fr 46%;
  align-items: center;
  gap: 16px 12px;
  padding-block: 22px;
  font: 500 16px/1.4 var(--font-sans);
}
.video-dialog__print {
  position: relative;
  grid-area: 1 / 2 / 3 / 3;
  margin-top: -40px;
  padding: 10px 3px;
  background: repeating-linear-gradient(90deg, #0b0d30 0 5px, #8187c2 5px 14px, #0b0d30 14px 19px);
  border: 3px solid #0b0d30;
  box-shadow:
    -3px 0 #79eaff,
    3px 3px #fb8fc9,
    7px 8px #484584;
  transform: rotate(2deg);
}
.video-dialog__tracks--poster img {
  display: block;
  width: 100%;
  aspect-ratio: 16 / 9;
  object-fit: contain;
  background: #080921;
  outline: 3px solid #080921;
}
.video-dialog__tracks--poster b {
  display: block;
  color: var(--color-signal-original);
  margin-bottom: 3px;
  font-size: 18px;
}
.video-dialog__tracks--poster div:last-child b {
  color: var(--color-signal-processed);
}
.video-dialog__scene strong span {
  margin-top: 6px;
  font-size: 0.64em;
  font-weight: 500;
  text-shadow: none;
}
.video-dialog__file {
  display: flex;
  gap: 12px;
  align-items: center;
  word-break: normal;
  font-weight: 500;
  margin-block: 16px 20px;
  text-wrap: pretty;
  text-align: left;
}
.video-dialog__file span {
  flex: none;
  white-space: nowrap;
  background: var(--color-raised);
  color: var(--color-text);
  padding: 5px 7px;
  font: 700 14px var(--font-mono);
}
.video-dialog__file bdi {
  min-width: 0;
}
@media (max-width: 610px) {
  .video-dialog__file {
    gap: 8px;
    margin-block: 12px 16px;
    font-size: 14px;
    line-height: 1.5;
  }
  .video-dialog__file span {
    padding-inline: 5px;
  }
  .video-dialog__tracks--poster {
    grid-template-columns: 1fr;
    padding-block: 12px 16px;
    gap: 12px;
    font-size: 14px;
  }
  .video-dialog__tracks--poster > div:not(.video-dialog__print) {
    display: flex;
    flex-wrap: wrap;
    justify-content: space-between;
    gap: 4px 8px;
  }
  .video-dialog__tracks--poster b {
    font-size: 14px;
    margin: 0;
  }
  .video-dialog__print {
    grid-area: 1 / 1;
    width: 49%;
    justify-self: end;
    margin-right: 3%;
    padding-block: 8px;
    margin-top: -26px;
    transform: rotate(-3deg);
  }
  .video-dialog__tracks--poster::before {
    content: "";
    grid-area: 1 / 1;
    width: 54%;
    height: 36px;
    background: repeating-linear-gradient(
      90deg,
      #7df4fc 0 2px,
      transparent 2px 4px,
      #ff8ecd 4px 6px,
      transparent 6px 8px
    );
    clip-path: polygon(
      0 46%,
      8% 46%,
      8% 37%,
      14% 37%,
      14% 20%,
      18% 20%,
      18% 40%,
      28% 40%,
      28% 30%,
      34% 30%,
      34% 7%,
      39% 7%,
      39% 24%,
      49% 24%,
      49% 39%,
      62% 39%,
      62% 18%,
      68% 18%,
      68% 32%,
      86% 32%,
      86% 44%,
      100% 44%,
      100% 56%,
      86% 56%,
      86% 68%,
      68% 68%,
      68% 82%,
      62% 82%,
      62% 61%,
      49% 61%,
      49% 76%,
      39% 76%,
      39% 93%,
      34% 93%,
      34% 70%,
      28% 70%,
      28% 60%,
      18% 60%,
      18% 80%,
      14% 80%,
      14% 63%,
      8% 63%,
      8% 54%,
      0 54%
    );
  }
  .video-dialog__scene strong span {
    font-size: 14px;
  }
}
@media (prefers-reduced-motion: no-preference) {
  .video-dialog__print {
    animation: deliver-film 320ms steps(6);
  }
  @keyframes deliver-film {
    from {
      transform: translateY(-24px) rotate(-3deg);
      opacity: 0;
    }
  }
}
</style>
