import { nativeAvailable } from "./nativeGate";

// 与旧本机入口分开，仅普通桌面启动页面注入此标记。
export function quickAvailable() {
  return nativeAvailable() && !!document.head.querySelector('meta[name="audiolens-quick"][content="1"]');
}
