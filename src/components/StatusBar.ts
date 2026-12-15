import { StatusBar as ExpoStatusBar } from "expo-status-bar";
import type { ComponentType } from "react";

// Expo implements the style prop on native and ignores it on web. The web
// declaration takes no props, so expose the shared app contract here.
export const StatusBar: ComponentType<{ style: "light" | "dark" }> = ExpoStatusBar;
