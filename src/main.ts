import { createApp } from "vue";
import App from "./ui/live/ModeHost.vue";
import { installGlobalDropGuard } from "./app/global-drop-guard";
import "./ui/styles/index.css";

installGlobalDropGuard();
createApp(App).mount("#app");
