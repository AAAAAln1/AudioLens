/**
 * 非网络 URL 白名单（QA-02）。
 *
 * W3C 命名空间常量、Vue 运行时错误文档地址与 x264 编码器信息只作为字符串存在，不会发起网络请求。
 * check-bundle 必须共用本模块，避免白名单漂移。
 */

/** 精确匹配的非网络 URL。 */
export const NON_NETWORK_URL_PATTERNS = [
  /http:\/\/www\.w3\.org\/1998\/Math\/MathML/g,
  /http:\/\/www\.w3\.org\/1999\/xlink/g,
  /http:\/\/www\.w3\.org\/2000\/svg/g,
  /https:\/\/vuejs\.org\/error-reference\/#runtime-[\w-]*/g,
  /(?<=dynamic linking, see )https:\/\/emscripten\.org\/docs\/compiling\/Dynamic-Linking\.html(?=["'])/g,
  /http:\/\/www\.videolan\.org\/x264\.html/g,
];

/**
 * 去除不会发起请求的命名空间与文档字符串。
 *
 * @param {string} text 文本
 * @returns {string} 处理后文本
 */
export function stripNonNetworkUrls(text) {
  let output = String(text);
  for (const pattern of NON_NETWORK_URL_PATTERNS) {
    output = output.replace(pattern, "");
  }
  return output;
}

/**
 * 判断文本剥离白名单后是否仍包含 http/https。
 *
 * @param {string} text 文本
 * @returns {boolean} 是否包含外部链接
 */
export function hasExternalUrl(text) {
  return /https?:\/\//.test(stripNonNetworkUrls(text));
}
