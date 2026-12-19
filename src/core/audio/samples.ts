/**
 * 预制样片清单。
 *
 * 样片全部来自静态资源（public/samples），核心层只声明路径与展示名；
 * 实际抓取与解码由运行时层完成，核心层不读取外部文件。
 */

/** 样片名称。 */
export type SampleName = "promo";

/** 样片静态资源路径（相对站点根目录）。 */
const SAMPLE_ASSETS: Record<SampleName, string> = {
  promo: "samples/audiolens-promo.mp4",
};

/** 样片展示名。 */
const SAMPLE_NAMES: Record<SampleName, string> = {
  promo: "AudioLens 宣传片.mp4",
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
 * 样片显示名。
 *
 * @param name 样片名
 * @returns 显示名
 */
export function sampleDisplayName(name: SampleName): string {
  return SAMPLE_NAMES[name];
}
