/**
 * 预制样片清单。
 *
 * 样片全部来自静态资源（public/samples），核心层只声明路径与展示名；
 * 实际抓取与解码由运行时层完成，核心层不读取外部文件。
 */

/** 样片名称。 */
export type SampleName = "promo" | "melodic";

/** 样片静态资源路径（相对站点根目录）。 */
const SAMPLE_ASSETS: Record<SampleName, string> = {
  promo: "samples/audiolens-promo.mp4",
  melodic: "samples/melodic-dubstep.mp4",
};

/** 样片可直接播放的音频资源路径（浏览器原生解码，不依赖 FFmpeg）。 */
const SAMPLE_AUDIO_ASSETS: Record<SampleName, string> = {
  promo: "samples/audiolens-promo.mp4",
  melodic: "samples/melodic-dubstep.mp3",
};

/** 快速导入与便携版打包共用同一组派生资源路径。 */
export function bundlePaths(assetPath: string) {
  const base = assetPath.replace(/\.[^./]+$/, "");
  return {
    audio: `${base}.mp3`,
    probe: `${base}.probe.json`,
    poster: `${base}.poster.jpg`,
  };
}

/** 样片展示名。 */
const SAMPLE_NAMES: Record<SampleName, string> = {
  promo: "AudioLens 宣传片.mp4",
  melodic: "Melodic Dubstep.mp4",
};

/**
 * 读取样片的静态资源路径。
 *
 * @param name 样片名
 * @returns 相对站点根目录的路径
 */
export function sampleAssetPath(name: SampleName): string {
  return SAMPLE_ASSETS[name];
}

/**
 * 读取样片的音频资源路径（用于网页实时调音台等直接播放场景）。
 *
 * @param name 样片名
 * @returns 相对站点根目录的音频路径
 */
export function sampleAudioAssetPath(name: SampleName): string {
  return SAMPLE_AUDIO_ASSETS[name];
}

/**
 * 样片显示名。
 *
 * @param name 样片名
 * @returns 显示名
 */
export function sampleDisplayName(name: SampleName): string {
  return SAMPLE_NAMES[name];
}
