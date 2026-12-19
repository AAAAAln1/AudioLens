import { createApp } from "vue";
import App from "./App.vue";
import { installGlobalDropGuard } from "./app/global-drop-guard";
import "./ui/styles/index.css";

installGlobalDropGuard();
createApp(App).mount("#app");
