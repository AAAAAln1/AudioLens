import { nativeAvailable } from "./nativeGate";
import { webPreviewAvailable } from "./webPreview";

// 与旧本机入口分开，仅普通桌面启动页面注入此标记；公开部署站点使用网页体验版调音台。
export function quickAvailable() {
  return (
    webPreviewAvailable() ||
    (nativeAvailable() && !!document.head.querySelector('meta[name="audiolens-quick"][content="1"]'))
  );
}
