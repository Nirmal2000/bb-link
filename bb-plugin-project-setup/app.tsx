import { definePluginApp } from "@get-bb/plugin-sdk/app";
import { HomeSection, SetupPage } from "./app/setup-page";

export default definePluginApp((app) => {
  app.slots.navPanel({
    id: "setup",
    title: "Project setup",
    icon: "Toolbox",
    path: "setup",
    component: SetupPage,
  });
  app.slots.homepageSection({
    id: "setup",
    title: "Project setup",
    component: HomeSection,
  });
});
