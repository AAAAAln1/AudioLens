import { nativeAvailable } from "./nativeGate";
import { showcaseAvailable } from "./showcase";

// 与旧本机入口分开，仅普通桌面启动页面注入此标记；公开部署站点展示本机版界面。
export function quickAvailable() {
  return (
    showcaseAvailable() ||
    (nativeAvailable() && !!document.head.querySelector('meta[name="audiolens-quick"][content="1"]'))
  );
}
