import { preloadChunk } from "../../lib/chunkReloadGuard";

export const loadThreadTerminalDrawer = () => import("../ThreadTerminalDrawer");

export function preloadThreadTerminalDrawer(): void {
  void preloadChunk(loadThreadTerminalDrawer);
}
